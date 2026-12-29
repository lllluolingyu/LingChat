"""Mobile-only transport. Only the loopback browser can issue or manage grants."""

from __future__ import annotations

import asyncio
import json
import secrets
import time
from collections.abc import Awaitable, Callable
from typing import Any, Literal, Never

from fastapi import (
    APIRouter,
    Depends,
    FastAPI,
    HTTPException,
    Request,
    Response,
    WebSocket,
)
from lingcore.agent import Agent
from lingcore.config import AgentProfile
from lingcore.message import Message, ToolCall
from pydantic import BaseModel, ConfigDict, Field, StrictInt

from lingchat.devices import Device, Devices, bearer
from lingchat.health import Health
from lingchat.home import InboxAction, inbox

API = "/api/mobile/v1"


class _NoModel:
    """Agenda reads use LingCore tools without creating a provider client."""

    def stream(
        self, messages: list[Message], tools: list[dict[str, Any]] | None = None
    ) -> Never:
        raise RuntimeError("Agenda reads cannot invoke a model")


class Claim(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: Literal["iPhone", "iPad", "Android"]


class Approval(BaseModel):
    code: str = Field(pattern=r"^[0-9]{6}$")


class Fork(BaseModel):
    model_config = ConfigDict(extra="forbid")
    through_seq: StrictInt = Field(ge=0)


def _session_card(row: dict[str, Any]) -> dict[str, Any]:
    return {key: row[key] for key in ("id", "title", "message_count")}


def local_owner(request: Request) -> bool:
    return (
        request.url.hostname in {"localhost", "127.0.0.1", "::1"}
        and request.client is not None
        and request.client.host in {"127.0.0.1", "::1"}
    )


def install_mobile(
    app: FastAPI,
    devices: Devices,
    profile: AgentProfile,
    launch_token: str,
    serve: Callable[[WebSocket, str | None], Awaitable[None]],
    sessions: Callable[[], Awaitable[dict[str, Any]]],
    fork: Callable[[str, int | None], Awaitable[dict[str, Any]]],
    health: Health | None,
) -> None:
    async def owner(request: Request) -> None:
        # A separate loopback authority keeps the launch token and pairing
        # controls off the proxied mobile surface. Never accept query tokens.
        supplied = request.headers.get("x-lingchat-token", "")
        if not local_owner(request) or not secrets.compare_digest(
            supplied.encode(), launch_token.encode()
        ):
            raise HTTPException(403, "Open the local LingChat URL on the host")

    admin = APIRouter(prefix="/api/devices", dependencies=[Depends(owner)])

    @admin.get("")
    async def status() -> dict[str, Any]:
        return devices.status()

    @admin.post("/invite")
    async def invite() -> dict[str, Any]:
        return devices.start()

    @admin.post("/invite/{ident}/approve")
    async def approve(ident: str, body: Approval) -> None:
        devices.decide(ident, body.code)

    @admin.delete("/invite/{ident}")
    async def cancel(ident: str) -> None:
        devices.decide(ident, None)

    @admin.delete("/{ident}")
    async def revoke(ident: str) -> None:
        await devices.revoke(ident)

    app.include_router(admin)

    async def secure(request: Request) -> None:
        if not devices.transport(request):
            raise HTTPException(403, "Use the configured HTTPS origin")

    async def paired(request: Request) -> Device:
        return devices.authenticate(request)

    mobile = APIRouter(prefix=API)

    @mobile.post("/claim", dependencies=[Depends(secure)])
    async def claim(request: Request, body: Claim) -> dict[str, Any]:
        return devices.claim(bearer(request), body.name)

    @mobile.delete("/claim", dependencies=[Depends(secure)])
    async def withdraw(request: Request) -> None:
        devices.withdraw(bearer(request))

    @mobile.post("/exchange", dependencies=[Depends(secure)])
    async def exchange(request: Request) -> dict[str, Any]:
        return devices.exchange(bearer(request))

    @mobile.get("/me")
    async def me(device: Device = Depends(paired)) -> dict[str, Any]:
        return {
            "profile": profile.name,
            "profile_id": devices.profile_id,
            "id": device.id,
            "expires": device.expires,
            "inbox": bool(getattr(profile, "home", None)),
            "health": health is not None,
            "today": "agenda_read" in profile.initial_tool_set(),
        }

    @mobile.delete("/me")
    async def unpair(device: Device = Depends(paired)) -> None:
        await devices.revoke(device.id)

    @mobile.get("/sessions", dependencies=[Depends(paired)])
    async def list_sessions() -> dict[str, Any]:
        listing = await sessions()
        return {
            "profile_id": devices.profile_id,
            "enabled": listing["enabled"],
            "sessions": [_session_card(row) for row in listing["sessions"]],
        }

    @mobile.get("/health", dependencies=[Depends(paired)])
    async def home_health(response: Response) -> dict[str, Any]:
        if health is None:
            raise HTTPException(404, "Home health unavailable")
        response.headers["Cache-Control"] = "no-store"
        return {**await health.report(), "profile_id": devices.profile_id}

    @mobile.post("/sessions/{sid}/fork", dependencies=[Depends(paired)])
    async def fork_session(sid: str, body: Fork | None = None) -> dict[str, Any]:
        return _session_card(await fork(sid, body.through_seq if body else None))

    @mobile.get("/inbox", dependencies=[Depends(paired)])
    def notifications() -> dict[str, Any]:
        return {**inbox(profile), "profile_id": devices.profile_id}

    @mobile.post("/inbox", dependencies=[Depends(paired)])
    def mark(change: InboxAction) -> dict[str, Any]:
        if change.action != "read":
            raise HTTPException(403, "Only individual acknowledgements are supported")
        return inbox(profile, change)

    @mobile.get("/today", dependencies=[Depends(paired)])
    async def today() -> dict[str, Any]:
        if "agenda_read" not in profile.initial_tool_set():
            raise HTTPException(404, "Agenda unavailable for this profile")
        # Use the same authorization and plugin dispatch as /today. No
        # conversation, model turn, or direct database reads from the client.
        offline = _NoModel()
        async with Agent.from_profile(
            profile, llm=offline, vision_llm=offline, rewrite_llm=offline
        ) as agent:
            (result,) = await agent._dispatch(
                [ToolCall(id="mobile-agenda", name="agenda_read", arguments={})]
            )
        if not result.ok:
            raise HTTPException(409, "Could not read this agenda")
        data = json.loads(result.content)
        return {
            key: data[key]
            for key in (
                "date",
                "timezone",
                "as_of",
                "calendar",
                "tasks",
                "reminders",
                "incomplete",
                "home",
            )
            if key in data
        }

    @mobile.get("/bootstrap")
    async def bootstrap(device: Device = Depends(paired)) -> dict[str, Any]:
        # Keep the other panels usable if an optional feature is unavailable.
        info = await me(device)
        result: dict[str, Any] = {"me": info}
        errors: list[str] = []
        if info["today"]:
            try:
                result["today"] = await today()
            except HTTPException:
                errors.append("today")
        if info["inbox"]:
            try:
                result["inbox"] = await asyncio.to_thread(notifications)
            except HTTPException:
                errors.append("inbox")
        return {**result, "unavailable": errors}

    @mobile.websocket("/ws")
    async def connect(ws: WebSocket, session: str | None = None) -> None:
        try:
            device = devices.authenticate(ws)
        except HTTPException:
            await ws.close(code=4401)
            return
        ws.state.mobile = True
        ws.state.mobile_profile_id = devices.profile_id
        devices.sockets[ws] = device.id
        try:
            async with asyncio.timeout(max(0, device.expires - time.time())):
                await serve(ws, session)
        except TimeoutError:
            await ws.close(code=4401)
        finally:
            devices.sockets.pop(ws, None)

    # Both encrypted transports dispatch exclusively to mobile routes.
    target = devices.channel.app if devices.channel else app
    target.include_router(mobile)
