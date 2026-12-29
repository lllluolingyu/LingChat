# Authentication, attachment and connection lifecycle adapted from LingChat.
# Copyright LingChat contributors; Apache-2.0. See LICENSE and NOTICE.
"""Server-owned sessions with one replaceable socket reader per session."""

from __future__ import annotations

import asyncio
import base64
import logging
import secrets
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import (
    Depends,
    FastAPI,
    HTTPException,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from lingcore.errors import ConfigError, SessionBusyError, SessionError
from lingcore.sessions import SessionStore
from pydantic import BaseModel, Field, StrictInt

from lingchat._web import install_browser_assets
from lingchat.browser_access import BrowserAccess
from lingchat.home import InboxAction, inbox

from .attachments import content_disposition, display_turns
from .backends._errors import public_error
from .backends.agy_backend import AgyBackend
from .backends.base import AgentBackend
from .backends.codex_backend import CodexBackend
from .backends.lingcore_backend import LingCoreBackend, ProfileCache
from .catalog import Catalog
from .connection import ChatConnection
from .diagnostics import doctor, live_models
from .protocol import ApprovalRequest, Decision, frame
from .store import Autonomy, SessionRecord, Store

BackendFactory = Callable[[SessionRecord, Store, ProfileCache], AgentBackend]
_WEB_DIR = Path(__file__).with_name("web")


class SessionCreate(BaseModel):
    model_id: str
    workspace: str
    fork_native_id: str | None = None
    # Typed, so an unknown level is a 422 from pydantic before the store is asked.
    autonomy: Autonomy = "ask"


class RenameBody(BaseModel):
    title: str


class ForkBody(BaseModel):
    through_seq: StrictInt | None = Field(default=None, ge=0)


def make_backend(
    rec: SessionRecord, store: Store, profiles: ProfileCache
) -> AgentBackend:
    if rec.backend == "lingcore":
        return LingCoreBackend(store, profiles)
    if rec.backend == "claude":
        try:
            from .backends.claude_backend import ClaudeBackend
        except ModuleNotFoundError as exc:
            if exc.name != "claude_agent_sdk":
                raise
            raise ValueError(
                "Claude support is not installed; install lingchat[claude]"
            ) from None
        return ClaudeBackend(store)
    if rec.backend == "codex":
        return CodexBackend(store)
    if rec.backend == "agy":
        return AgyBackend(store)
    raise ValueError(f"unsupported backend {rec.backend}")


def create_app(
    *,
    config: str | Path | None = None,
    catalog: Catalog | None = None,
    store_path: str | Path | None = None,
    auth_token: str | None = None,
    require_auth: bool = True,
    backend_factory: BackendFactory = make_backend,
) -> FastAPI:
    models_catalog = catalog or Catalog.load(config)
    store = Store(store_path)
    profiles = ProfileCache()
    store.native_reader = profiles.read_history
    token = auth_token or secrets.token_urlsafe(32)
    attached: dict[str, ChatConnection | None] = {}
    shutting_down = False
    model_lock = asyncio.Lock()
    models_loaded = False
    model_notice: str | None = None

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        nonlocal shutting_down
        try:
            yield
        finally:
            shutting_down = True
            # Signal every session before waiting for any one backend to exit.
            results = await asyncio.gather(
                *(conn.close() for conn in list(attached.values()) if conn),
                return_exceptions=True,
            )
            for result in results:
                if isinstance(result, BaseException):
                    logging.getLogger(__name__).error(
                        "Session shutdown failed (%s)", type(result).__name__
                    )
            attached.clear()
            profiles.close()
            store.close()

    app = FastAPI(title="Agent-Chat-GUI", lifespan=lifespan)
    install_browser_assets(app)
    app.state.auth_token = token
    app.state.catalog = models_catalog
    app.state.store = store
    app.state.sessions = attached

    access = BrowserAccess(app, "x-agentgui-token", token if require_auth else None)
    auth = access.require_header

    def get(sid: str) -> SessionRecord:
        rec = store.get(sid)
        if not rec:
            raise HTTPException(404, "unknown session")
        return rec

    @app.get("/api/models", dependencies=[Depends(auth)])
    async def models(live: bool = True) -> dict[str, Any]:
        nonlocal models_loaded, model_notice
        if live and not models_loaded:
            async with model_lock:
                if not models_loaded:
                    discovered, model_notice = await live_models()
                    for entry in discovered:
                        models_catalog.entries.setdefault(entry.id, entry)
                    models_loaded = True
        choices = []
        for entry in models_catalog.entries.values():
            choice = entry.to_wire()
            if entry.backend == "lingcore":
                try:
                    profile = profiles.profile(entry.options["profile"])
                except (ConfigError, OSError):
                    pass  # A broken catalog entry must not hide other models.
                else:
                    if getattr(profile, "home", None) is not None:
                        choice["home_workspace"] = str(profile.workspace_path())
            choices.append(choice)
        return {
            "models": choices,
            "notice": model_notice,
            "workspace": str(Path.cwd()),
            "recent_workspaces": list(
                dict.fromkeys(s["workspace"] for s in store.list_sessions())
            )[:20],
        }

    @app.get("/api/doctor", dependencies=[Depends(auth)])
    async def health() -> dict[str, Any]:
        return await doctor(models_catalog)

    def home_sessions(model_id: str) -> SessionStore:
        entry = models_catalog.entries.get(model_id)
        if not require_auth:
            raise HTTPException(403, "Home sessions require authentication")
        if not entry or entry.backend != "lingcore":
            raise HTTPException(404, "This model has no home sessions")
        path = entry.options["profile"]
        try:
            if getattr(profiles.profile(path), "home", None) is None:
                raise HTTPException(404, "This profile has no home sessions")
            _, native = profiles.get(path)
        except (ConfigError, SessionError, OSError, ValueError):
            raise HTTPException(409, "Could not open home session history") from None
        if native is None:
            raise HTTPException(409, "This profile has session history disabled")
        return native

    @app.get("/api/home/sessions", dependencies=[Depends(auth)])
    async def list_home_sessions(model_id: str) -> dict[str, Any]:
        native = home_sessions(model_id)
        return {
            "sessions": [
                {"id": s.id, "title": s.title}
                for s in native.list(limit=100)
                if s.message_count
            ]
        }

    @app.get("/api/sessions", dependencies=[Depends(auth)])
    async def sessions() -> dict[str, Any]:
        return {
            "enabled": True,
            "sessions": store.list_sessions(),
            "temporary": store.temporary,
        }

    @app.post("/api/sessions", dependencies=[Depends(auth)])
    async def create_session(body: SessionCreate) -> dict[str, Any]:
        entry = models_catalog.entries.get(body.model_id)
        if entry is None:
            raise HTTPException(422, "unknown model; select an entry from /api/models")
        try:
            if entry.backend == "lingcore":
                profile = profiles.profile(entry.options["profile"])
                if (
                    getattr(profile, "home", None) is not None
                    and Path(body.workspace).expanduser().resolve()
                    == profile.workspace_path()
                ):
                    profile.workspace_path().mkdir(parents=True, exist_ok=True)
            if body.fork_native_id is None:
                rec = store.create(
                    entry,
                    body.workspace,
                    body.autonomy,
                    persistent=entry.backend != "lingcore" or profile.sessions.enabled,
                )
            else:
                native = home_sessions(body.model_id)
                source = native.get(body.fork_native_id)
                if source is None or source.delegation is not None:
                    raise HTTPException(404, "Unknown home conversation")
                forked = native.fork_session(source.id)
                try:
                    rec = store.create(
                        entry,
                        body.workspace,
                        body.autonomy,
                        native_id=forked.id,
                        title=forked.title,
                    )
                    store.own_native(rec, native.db_path)
                except Exception:
                    native.delete(forked.id)
                    raise
        except SessionError as exc:
            raise HTTPException(409, str(exc)) from None
        except (ConfigError, OSError):
            raise HTTPException(
                422, "Could not open the LingCore profile or its workspace"
            ) from None
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
        return rec.to_wire()

    def home_inbox(sid: str, change: InboxAction | None = None) -> dict[str, Any]:
        if not require_auth:
            raise HTTPException(403, "The home inbox requires authentication")
        rec = get(sid)
        if rec.backend != "lingcore":
            raise HTTPException(404, "This backend has no home inbox")
        return inbox(profiles.profile(rec.options["profile"]), change)

    @app.get("/api/sessions/{sid}/home/inbox", dependencies=[Depends(auth)])
    def get_home_inbox(sid: str) -> dict[str, Any]:
        return home_inbox(sid)

    @app.post("/api/sessions/{sid}/home/inbox", dependencies=[Depends(auth)])
    def change_inbox(sid: str, change: InboxAction) -> dict[str, Any]:
        return home_inbox(sid, change)

    @app.get("/api/sessions/{sid}", dependencies=[Depends(auth)])
    async def transcript(sid: str) -> dict[str, Any]:
        rec = get(sid)
        conn = attached.get(sid)
        if conn:
            return {**rec.to_wire(), **conn.history()}
        return {**rec.to_wire(), "turns": display_turns(store.turns(sid))}

    @app.patch("/api/sessions/{sid}", dependencies=[Depends(auth)])
    async def rename(sid: str, body: RenameBody) -> dict[str, Any]:
        rec = get(sid)
        if not body.title.strip():
            raise HTTPException(422, "title must not be empty")
        rec.title = body.title.strip()[:200]
        store.save(rec)
        conn = attached.get(sid)
        if conn:
            conn.session.title = rec.title
        return rec.to_wire()

    @app.delete("/api/sessions/{sid}", dependencies=[Depends(auth)])
    async def delete(sid: str) -> dict[str, bool]:
        conn = attached.get(sid)
        if sid in attached and (
            conn is None or conn.channel.viewer is not None or conn.busy
        ):
            raise HTTPException(409, "session is connected or still running")
        if conn:
            attached[sid] = None
            try:
                await conn.close()
            finally:
                attached.pop(sid, None)
        rec = get(sid)
        if rec.backend == "lingcore" and rec.native_id and store.owns_native(rec):
            # A legacy/imported row is a view only. Never infer ownership
            # from matching titles, native IDs or profile names.
            attached[sid] = None
            try:
                _, native = profiles.get(rec.options["profile"])
                if native is None or not store.owns_native(rec, native.db_path):
                    raise HTTPException(
                        409, "The original history store is unavailable or shared."
                    )
                await asyncio.to_thread(
                    native.delete, rec.native_id, workspace=Path(rec.workspace)
                )
            except (SessionBusyError, SessionError, ConfigError, OSError):
                raise HTTPException(
                    409, "The original chat is in use or unavailable."
                ) from None
            finally:
                attached.pop(sid, None)
        if not store.delete(sid):
            raise HTTPException(404, "unknown session")
        return {"ok": True}

    @app.post("/api/sessions/{sid}/fork", dependencies=[Depends(auth)])
    async def fork(sid: str, body: ForkBody) -> dict[str, Any]:
        rec = get(sid)
        conn = attached.get(sid)
        if sid in attached and (conn is None or conn.busy or not conn.started):
            raise HTTPException(409, "wait for or stop the current turn before forking")
        backend = conn.backend if conn else backend_factory(rec, store, profiles)
        if conn:
            conn.forking = True
            conn.idle.clear()
        else:
            attached[sid] = None

        async def deny(_request: ApprovalRequest) -> Decision:
            return "deny"

        try:
            if conn is None and isinstance(backend, LingCoreBackend) and rec.native_id:
                return backend.fork_stored(rec, body.through_seq).to_wire()
            if not conn:
                await backend.start(rec, deny)
            if not backend.capabilities.fork:
                raise ValueError("this backend cannot fork sessions")
            return (await backend.fork(body.through_seq)).to_wire()
        except Exception as exc:
            raise HTTPException(409, public_error(exc)) from None
        finally:
            if conn:
                conn.forking = False
                conn.mark_idle()
            else:
                try:
                    await backend.close()
                finally:
                    attached.pop(sid, None)

    @app.get(
        "/api/sessions/{sid}/messages/{seq}/attachments/{index}",
        dependencies=[Depends(auth)],
    )
    async def attachment(sid: str, seq: int, index: int) -> Response:
        get(sid)
        for turn in store.turns(sid):
            if turn["seq"] != seq:
                continue
            for msg in turn["frames"]:
                items = msg.get("attachments", [])
                if 0 <= index < len(items) and items[index].get("data"):
                    item = items[index]
                    return Response(
                        base64.b64decode(item["data"], validate=True),
                        media_type="application/octet-stream",
                        headers={
                            "Content-Disposition": content_disposition(
                                item.get("name")
                            ),
                            "X-Content-Type-Options": "nosniff",
                            "Cache-Control": "no-store",
                        },
                    )
        raise HTTPException(404, "attachment not found")

    @app.websocket("/ws")
    async def websocket(ws: WebSocket, session: str | None = None) -> None:
        if not await access.authorize(ws, session):
            return
        await ws.accept(subprotocol=getattr(ws.state, "browser_protocol", None))
        if shutting_down:
            await ws.close(code=1012)
            return
        rec = store.get(session) if session else None
        if rec is None:
            await ws.send_json(
                {
                    "type": "error",
                    "message": "Select New chat or an existing session first.",
                }
            )
            await ws.close(code=4404)
            return
        conn = attached.get(rec.id)
        if rec.id in attached and (
            conn is None or conn.channel.viewer is not None or not conn.started
        ):
            await ws.send_json({"type": "session_busy", "session": rec.id})
            await ws.close(code=4409)
            return
        # A dead native reader cannot recover by reattaching its old socket.
        # Rebuild the CLI from the saved native session on the next connection.
        retired = (
            conn if conn and conn.native_task and conn.native_task.done() else None
        )
        if retired:
            conn = None
        if conn:
            conn.channel.viewer = ws  # reserve without streaming before hello
        else:
            attached[rec.id] = None
        try:
            if retired:
                await retired.close()
            if conn is None:
                if not Path(rec.workspace).is_dir():
                    raise ValueError("the session workspace no longer exists")
                conn = ChatConnection(
                    ws, rec, store, backend_factory(rec, store, profiles)
                )
                attached[rec.id] = conn
            scoped = (
                profiles.profile(rec.options["profile"])
                if require_auth
                and rec.backend == "lingcore"
                and "profile" in rec.options
                else None
            )
            await conn.serve(ws, inbox_profile=scoped)
        except SessionBusyError:
            await ws.send_json(
                {"type": "session_busy", "session": rec.id, "external": True}
            )
            await ws.close(code=4409)
        except WebSocketDisconnect:
            pass
        except Exception as exc:
            try:
                # Profile validation errors may embed expanded environment values.
                message = (
                    "Check the LingCore profile with lingcore doctor and restart AgentGUI."
                    if isinstance(exc, ConfigError)
                    else public_error(exc)
                )
                await ws.send_json(frame("error", message=message).to_wire())
                await ws.close(code=4411)
            except (WebSocketDisconnect, RuntimeError):
                pass
        finally:
            if conn:
                conn.channel.detach(ws)
            if conn is None or not conn.started:
                if conn:
                    await conn.close()
                attached.pop(rec.id, None)

    @app.get("/")
    async def index() -> FileResponse:
        return FileResponse(
            _WEB_DIR / "index.html", headers={"Referrer-Policy": "no-referrer"}
        )

    app.mount("/", StaticFiles(directory=_WEB_DIR), name="static")
    return app
