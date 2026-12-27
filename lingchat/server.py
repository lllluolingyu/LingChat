"""LingChat WebSocket bridge — drive a LingCore agent from a browser.

LingChat lives *outside* the ``lingcore`` package on purpose: the core stays
frontend-agnostic (invariant 3 in LingCore's AGENTS.md). This module is a
thin adapter that implements the same contract the CLI does — stream
``AgentEvent``s out, and answer the agent's ``confirm`` callback — but over a
WebSocket instead of a terminal.

The one subtlety is the confirmation round-trip. While ``agent.run`` is
streaming, a tool (e.g. ``run_shell``) may call ``ctx.confirm`` and block until
the human answers. The browser's answer arrives as a separate inbound message,
so a single **reader task** owns the socket: it starts agent turns and resolves
pending confirm futures, letting a confirm reply be read *concurrently* with an
in-flight run.

Sessions: the app opens the profile's ``SessionStore`` once (history lives in
``<profile_dir>/sessions.db``; see ``lingcore.sessions``). Each WebSocket may
carry ``?session=<id>`` to resume; without it a fresh id is allocated. Ids are
authoritative in the ``hello`` message — an unknown-but-well-formed client id
is simply adopted (rows are lazy, so reconnecting before ever speaking costs
nothing). A session already attached in this process is refused with
``session_busy`` so two tabs cannot interleave one transcript. REST endpoints
under ``/api/sessions`` serve the sidebar: list, transcript + durable runtime
events, cursor-based event replay, atomic prefix fork, rename, and delete.
"""

from __future__ import annotations

import asyncio
import base64
import logging
import secrets
from collections.abc import AsyncIterator
from contextlib import AbstractAsyncContextManager, asynccontextmanager, nullcontext
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

from fastapi import (
    Depends,
    FastAPI,
    Header,
    HTTPException,
    Query,
    WebSocket,
    WebSocketDisconnect,
)
from fastapi import Path as PathParam
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles
from lingcore.config import AgentProfile
from lingcore.errors import ConfigError, SessionBusyError, SessionError
from lingcore.sessions import is_session_id, new_session_id, open_store
from pydantic import BaseModel, Field, StrictInt

from lingchat._web import install_browser_assets
from lingchat.devices import Devices
from lingchat.health import Health
from lingchat.home import InboxAction, inbox
from lingchat.model_selection import choose_start
from lingchat.protocol import _content_disposition, _replay_events, _stored_to_display
from lingchat.protocol import _event_to_msg as _event_to_msg
from lingchat.session import LLMFactory, WebSession
from lingchat.session import shell_runner_label as shell_runner_label

if TYPE_CHECKING:
    from lingcore.home.activity import HomeActivity

    from lingchat.encrypted import EncryptedMobile
    from lingchat.service.browser import BrowserLink


def _find_web_dir() -> Path:
    """Locate the static UI: ``lingchat/web`` in an installed wheel (the build
    force-includes it there), ``../web`` in a repo checkout."""
    pkg_local = Path(__file__).resolve().parent / "web"
    if pkg_local.is_dir():
        return pkg_local
    return Path(__file__).resolve().parent.parent / "web"


_WEB_DIR = _find_web_dir()


class _RenameBody(BaseModel):
    title: str


class _ForkBody(BaseModel):
    through_seq: StrictInt | None = Field(default=None, ge=0)
    title: str | None = None


def create_app(
    profile_path: str | Path | AgentProfile,
    workspace: str | None = None,
    llm_factory: LLMFactory | None = None,
    *,
    require_auth: bool = True,
    auth_token: str | None = None,
    allowed_origins: list[str] | None = None,
    host_home: bool = False,
    lark_config: str | None = None,
    telegram_config: str | None = None,
    home_service: AbstractAsyncContextManager[HomeActivity | None] | None = None,
    mobile_origin: str | None = None,
    mobile_wifi: str | None = None,
    mobile_relay: str | None = None,
    relay_key_file: Path | None = None,
    device_directory: Path | None = None,
    browser_link: BrowserLink | None = None,
) -> FastAPI:
    """Build the FastAPI app for a given profile.

    The profile and its session store are loaded once. Server-owned Agents
    keep isolated tool options and continue working between viewer connections.
    A reconnect reuses the live Agent; after a restart it loads stored history.
    ``llm_factory`` overrides the LLM client per runtime (tests inject a
    scripted fake; default builds a real client from the profile).

    Authentication boundary (the agent can run shell — treat the port as
    remote code execution): when ``require_auth`` is true (the default) every
    desktop ``/ws`` and ``/api`` request must present a high-entropy per-launch token
    (``auth_token`` or an auto-generated one, exposed as ``app.state.auth_token``
    and printed by the CLI) via the ``token`` query param or ``X-LingChat-Token``
    header, and a WebSocket carrying an ``Origin`` header must match the server's
    own origin (blocking cross-site WebSocket hijacking from a malicious page).
    Device management additionally requires a local header-authenticated
    request. Opt-in ``/api/mobile/v1`` endpoints use separate credentials.
    Tests pass ``require_auth=False`` to exercise the bridge without the gate.
    """
    home_profile = (
        profile_path
        if isinstance(profile_path, AgentProfile)
        else AgentProfile.load(profile_path)
    )
    profile = home_profile.model_copy(deep=True) if workspace else home_profile
    if workspace:
        if getattr(profile, "home", None) is not None:
            profile.tool_options["_home_workspace"] = str(home_profile.workspace_path())
        profile.workspace = workspace
    if host_home and getattr(home_profile, "home", None) is None:
        raise ConfigError("--home requires a home-enabled profile")
    base_dir = Path.cwd()

    token: str | None = None
    if require_auth:
        token = auth_token or secrets.token_urlsafe(32)

    def _token_ok(provided: str | None) -> bool:
        if not require_auth:
            return True
        return bool(provided) and secrets.compare_digest(provided or "", token or "")

    def _origin_ok(origin: str | None, host_header: str | None, scheme: str) -> bool:
        """Accept a WebSocket handshake's Origin.

        No Origin (a non-browser client) is allowed — the token still gates it.
        A browser always sends Origin; it must match the server's own origin —
        scheme AND authority (or an explicit ``allowed_origins`` entry) — so a
        page on another origin cannot open the socket even from loopback.
        Comparing the netloc alone is not enough: ``https://host`` and
        ``http://host`` are different origins, and a cross-scheme page must be
        refused like any other foreign one. ``scheme`` is the page scheme the
        connection implies ("https" for a wss/https request, else "http").
        """
        if origin is None:
            return True
        if allowed_origins is not None:
            return origin in allowed_origins
        if not host_header:
            return False
        parsed = urlsplit(origin)
        return parsed.scheme == scheme and parsed.netloc == host_header

    devices = None
    if sum(x is not None for x in (mobile_origin, mobile_wifi, mobile_relay)) > 1:
        raise ValueError("Choose exactly one mobile transport")
    if (mobile_relay is None) != (relay_key_file is None):
        raise ValueError("Relay mode requires both an endpoint and a key file")
    channel: EncryptedMobile | None = None
    if mobile_wifi is not None:
        from lingchat.wifi import Wifi

        channel = Wifi(mobile_wifi)
    elif mobile_relay is not None and relay_key_file is not None:
        from lingchat.relay_client import RelayClient

        channel = RelayClient(mobile_relay, relay_key_file, profile.workspace_path())
    if mobile_origin is not None or channel is not None:
        if not require_auth:
            raise ValueError("Mobile pairing requires authenticated LingChat")
        devices = Devices(mobile_origin, profile, device_directory, channel=channel)
    store, notice = open_store(profile)
    if notice:
        print(f"lingchat: {notice}")
    # Runtimes outlive their viewers. None reserves a session during deletion.
    attached: dict[str, WebSession | None] = {}
    health = (
        Health(home_profile, store, channel, attached)
        if getattr(home_profile, "home", None) is not None
        else None
    )
    shutting_down = False

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        nonlocal shutting_down
        try:
            service = home_service
            if service is None and host_home:
                from lingcore.home.service import running_home

                service = running_home(
                    home_profile, lark=lark_config, telegram=telegram_config
                )
            async with (
                service if service is not None else nullcontext() as activity,
                channel.listen() if channel else nullcontext(),
            ):
                if health is not None:
                    health.activity = activity
                yield
        finally:
            shutting_down = True
            results = await asyncio.gather(
                *(session.aclose() for session in list(attached.values()) if session),
                return_exceptions=True,
            )
            for result in results:
                if isinstance(result, BaseException):
                    logging.getLogger(__name__).error(
                        "Session shutdown failed (%s)", type(result).__name__
                    )
            attached.clear()
            if store is not None:
                store.close()

    app = FastAPI(title="LingChat", lifespan=lifespan)
    install_browser_assets(app)
    app.state.auth_token = token
    app.state.profile = profile
    app.state.sessions = attached
    app.state.health = health
    if browser_link is not None and token is not None:
        browser_link.install(app)

    async def _require_token(
        x_lingchat_token: str | None = Header(default=None),
        token_q: str | None = Query(default=None, alias="token"),
    ) -> None:
        if not _token_ok(x_lingchat_token or token_q):
            raise HTTPException(status_code=401, detail="invalid or missing token")

    from lingchat.superagent import install_panel

    install_panel(app, profile, _require_token, authenticated=require_auth)

    @app.get("/api/home/health", dependencies=[Depends(_require_token)])
    async def home_health(response: Response) -> dict[str, Any]:
        if not require_auth or health is None:
            raise HTTPException(404, "Home health unavailable")
        response.headers["Cache-Control"] = "no-store"
        return await health.report()

    @app.get("/api/home/inbox", dependencies=[Depends(_require_token)])
    def home_inbox() -> dict[str, Any]:
        if not require_auth:
            raise HTTPException(403, "The home inbox requires authentication")
        return inbox(profile)

    @app.post("/api/home/inbox", dependencies=[Depends(_require_token)])
    def change_inbox(change: InboxAction) -> dict[str, Any]:
        if not require_auth:
            raise HTTPException(403, "The home inbox requires authentication")
        return inbox(profile, change)

    @app.websocket("/ws")
    async def ws_endpoint(
        ws: WebSocket, session: str | None = None, token: str | None = None
    ) -> None:  # pragma: no cover - exercised via TestClient
        # Authenticate BEFORE accepting: reject a bad origin or missing token at
        # the handshake so an unauthorized page never opens the socket.
        page_scheme = "https" if ws.url.scheme in ("wss", "https") else "http"
        if not _origin_ok(
            ws.headers.get("origin"), ws.headers.get("host"), page_scheme
        ):
            await ws.close(code=4403)
            return
        if not _token_ok(token or ws.headers.get("x-lingchat-token")):
            await ws.close(code=4401)
            return
        await serve(ws, session)

    async def serve(ws: WebSocket, session: str | None) -> None:
        await ws.accept()
        if shutting_down or (health and health.paused()):
            await ws.close(code=1012)
            return
        # Even a history-disabled profile can reattach while this server lives.
        sid = session if (session and is_session_id(session)) else new_session_id()
        # A phone may reconnect with a session from the previous profile.
        # Never create a new conversation under that other profile's ID.
        if (
            session == sid
            and getattr(ws.state, "mobile", False)
            and sid not in attached
            and (store is None or store.get(sid) is None)
        ):
            sid = new_session_id()
        web_session = attached.get(sid)
        if sid in attached and (
            web_session is None or web_session.channel.viewer is not None
        ):
            busy: dict[str, Any] = {"type": "session_busy", "session": sid}
            if getattr(ws.state, "mobile", False):
                busy["can_fork"] = store is not None and store.get(sid) is not None
            await ws.send_json(busy)
            await ws.close(code=4409)
            return
        try:
            if web_session is None:
                attached[sid] = None
                model = None
                while web_session is None:
                    try:
                        web_session = WebSession(
                            ws,
                            profile,
                            base_dir,
                            llm_factory=llm_factory,
                            store=store,
                            session_id=sid,
                            start_model=model,
                            paused=health.paused if health else None,
                        )
                    except ConfigError as exc:
                        model = await choose_start(ws, sid, profile, exc)
                        if shutting_down:
                            await ws.close(code=1012)
                            return
                attached[sid] = web_session
            web_session.channel.viewer = ws
            await web_session.serve(ws, inbox_profile=profile if require_auth else None)
        except SessionBusyError:
            await ws.send_json(
                {"type": "session_busy", "session": sid, "external": True}
            )
            await ws.close(code=4409)
        except WebSocketDisconnect:
            pass
        finally:
            if web_session is not None:
                web_session.channel.detach(ws)
            else:
                attached.pop(sid, None)

    @app.get("/api/sessions", dependencies=[Depends(_require_token)])
    async def desktop_sessions() -> dict[str, Any]:
        # Keep management reachable even if the conversation is locked or
        # the selected model can't start.
        data = await list_sessions()
        if health is not None and require_auth:
            data["home_enabled"] = True
        if devices is not None:
            data["devices_enabled"] = True
        return data

    async def list_sessions() -> dict[str, Any]:
        if store is None:
            # notice tells the sidebar *why* history is off (None when the
            # profile opted out via sessions.enabled: false).
            return {"enabled": False, "notice": notice, "sessions": []}
        return {
            "enabled": True,
            "notice": None,
            "sessions": [s.model_dump(mode="json") for s in store.list()],
        }

    @app.get("/api/sessions/{session_id}")
    async def get_session(
        session_id: str, _: None = Depends(_require_token)
    ) -> dict[str, Any]:
        if store is None:
            raise HTTPException(status_code=404, detail="unknown session")
        meta = store.get(session_id)
        if meta is None:
            raise HTTPException(status_code=404, detail="unknown session")
        display = [
            _stored_to_display(record.seq, record.message)
            for record in store.message_records(session_id)
        ]
        return {
            **meta.model_dump(mode="json"),
            "messages": display,
            "events": _replay_events(store, session_id),
            "event_cursor": store.event_cursor(session_id),
        }

    @app.get("/api/sessions/{session_id}/messages/{seq}/attachments/{index}")
    async def download_attachment(
        session_id: str,
        seq: int,
        index: int = PathParam(ge=0),
        _: None = Depends(_require_token),
    ) -> Response:
        if store is None or store.get(session_id) is None:
            raise HTTPException(status_code=404, detail="attachment not found")
        record = next(
            (item for item in store.message_records(session_id) if item.seq == seq),
            None,
        )
        if record is None or index >= len(record.message.attachments):
            raise HTTPException(status_code=404, detail="attachment not found")
        attachment = record.message.attachments[index]
        try:
            data = base64.b64decode(attachment.data, validate=True)
        except ValueError:
            raise HTTPException(
                status_code=404, detail="attachment not found"
            ) from None
        return Response(
            content=data,
            media_type="application/octet-stream",
            headers={
                "Content-Disposition": _content_disposition(attachment.name),
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "no-store",
            },
        )

    @app.get("/api/sessions/{session_id}/events")
    async def replay_session_events(
        session_id: str,
        after: int = Query(default=-1, ge=-1),
        _: None = Depends(_require_token),
    ) -> dict[str, Any]:
        if store is None:
            raise HTTPException(status_code=404, detail="unknown session")
        meta = store.get(session_id)
        if meta is None:
            raise HTTPException(status_code=404, detail="unknown session")
        return {
            "session": session_id,
            "events": _replay_events(store, session_id, after=after),
            # Never move a caller's cursor backwards when Edit removed the
            # branch containing its last event. AUTOINCREMENT guarantees the
            # next replacement event will still compare greater than ``after``.
            "cursor": max(after, store.event_cursor(session_id)),
        }

    @app.post("/api/sessions/{session_id}/fork", dependencies=[Depends(_require_token)])
    async def fork_session(
        session_id: str,
        body: _ForkBody,
    ) -> dict[str, Any]:
        if store is None or store.get(session_id) is None:
            raise HTTPException(status_code=404, detail="unknown session")
        live = attached.get(session_id)
        if session_id in attached and (live is None or live.busy):
            raise HTTPException(
                status_code=409, detail="wait for or stop the active turn"
            )
        title: str | None = None
        if body.title is not None:
            title = body.title.strip()
            if not title:
                raise HTTPException(status_code=422, detail="title must not be empty")
        try:
            forked = store.fork_session(
                session_id,
                through_seq=body.through_seq,
                title=title,
            )
        except SessionError as exc:
            # The source exists, so remaining failures describe a boundary that
            # cannot form a valid branch (missing seq, incomplete tool block,
            # empty/corrupt source). Nothing was copied: the core operation is
            # transactional.
            raise HTTPException(status_code=409, detail=str(exc)) from None
        return forked.model_dump(mode="json")

    @app.delete("/api/sessions/{session_id}")
    async def delete_session(
        session_id: str, _: None = Depends(_require_token)
    ) -> dict[str, Any]:
        if store is None:
            raise HTTPException(status_code=404, detail="unknown session")
        live = attached.get(session_id)
        if session_id in attached and (
            live is None or live.channel.viewer is not None or live.busy
        ):
            # A live SessionContext would lazily re-create the row on its next
            # append — deleting under it would just resurrect a husk.
            raise HTTPException(
                status_code=409, detail="session is connected or still running"
            )
        if live:
            attached[session_id] = None
            try:
                await live.aclose()
            finally:
                attached.pop(session_id, None)
        try:
            deleted = store.delete(session_id)
        except SessionBusyError:
            raise HTTPException(409, "session is active on another end") from None
        if not deleted:
            raise HTTPException(status_code=404, detail="unknown session")
        return {"ok": True}

    @app.patch("/api/sessions/{session_id}")
    async def rename_session(
        session_id: str, body: _RenameBody, _: None = Depends(_require_token)
    ) -> dict[str, Any]:
        title = body.title.strip()
        if store is None or not title:
            raise HTTPException(
                status_code=404 if store is None else 422,
                detail="unknown session"
                if store is None
                else "title must not be empty",
            )
        try:
            meta = store.rename(session_id, title)
        except SessionBusyError:
            raise HTTPException(409, "session is active on another end") from None
        except SessionError:
            raise HTTPException(status_code=404, detail="unknown session") from None
        return meta.model_dump(mode="json")

    if devices is not None and token is not None:
        from lingchat.mobile import install_mobile

        async def fork_mobile(sid: str, through_seq: int | None) -> dict[str, Any]:
            return await fork_session(sid, _ForkBody(through_seq=through_seq))

        install_mobile(
            app, devices, profile, token, serve, list_sessions, fork_mobile, health
        )

    @app.get("/")
    async def index() -> FileResponse:
        return FileResponse(_WEB_DIR / "index.html")

    app.mount("/", StaticFiles(directory=_WEB_DIR), name="static")
    return app
