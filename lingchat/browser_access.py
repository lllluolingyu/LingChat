"""Shared browser login and single-use WebSocket upgrades."""

from __future__ import annotations

import secrets
import sys
import time
from collections import OrderedDict

from fastapi import FastAPI, HTTPException, Request, WebSocket
from starlette.requests import HTTPConnection

_PROTOCOL = "lingchat.v2"
_MAX_TICKETS = 256


class BrowserAccess:
    """All operations that spend a ticket run synchronously on the app loop."""

    def __init__(
        self,
        app: FastAPI,
        header: str,
        token: str | None,
        allowed_origins: list[str] | None = None,
    ) -> None:
        self.header = header
        self.token = token
        self.origins = allowed_origins
        self.tickets: OrderedDict[str, tuple[float, str | None]] = OrderedDict()
        self.entry: tuple[str, float] | None = None
        app.state.browser_access = self
        app.post("/api/ws-ticket", include_in_schema=False)(self.issue)
        app.post("/api/browser-login", include_in_schema=False)(self.login)

    def _origin_ok(self, conn: HTTPConnection) -> bool:
        origins = conn.headers.getlist("origin")
        if not origins:
            return True
        if len(origins) != 1:
            return False
        if self.origins is not None:
            return origins[0] in self.origins
        scheme = "https" if conn.scope["scheme"] in ("wss", "https") else "http"
        host = conn.headers.get("host")
        return bool(host and origins[0] == f"{scheme}://{host}")

    def _authenticated(self, conn: HTTPConnection) -> bool:
        values = conn.headers.getlist(self.header)
        return self.token is None or (
            len(values) == 1
            and secrets.compare_digest(values[0].encode(), self.token.encode())
        )

    async def require_header(self, request: Request) -> None:
        if not self._authenticated(request):
            raise HTTPException(401, "invalid or missing token")

    def launch_fragment(self) -> str:
        if self.token is None:
            return ""
        if sys.stdout.isatty():
            return "#token=" + self.token
        # Redirected output can be retained indefinitely. Keep the one-click
        # handoff but never print the reusable credential there.
        self.entry = (secrets.token_urlsafe(32), time.monotonic() + 300)
        return "#entry=" + self.entry[0]

    async def login(self, request: Request) -> dict[str, str]:
        key = request.headers.get("x-browser-entry", "")
        if (
            not self._origin_ok(request)
            or self.entry is None
            or self.token is None
            or time.monotonic() >= self.entry[1]
            or not secrets.compare_digest(key.encode(), self.entry[0].encode())
        ):
            raise HTTPException(401, "This launch link is unavailable.")
        self.entry = None
        return {"token": self.token}

    async def issue(
        self, request: Request, session: str | None = None
    ) -> dict[str, str]:
        await self.require_header(request)
        if not self._origin_ok(request):
            raise HTTPException(403, "invalid origin")
        if session is not None and len(session) > 256:
            raise HTTPException(400, "invalid session")
        now = time.monotonic()
        while self.tickets and (
            len(self.tickets) >= _MAX_TICKETS
            or next(iter(self.tickets.values()))[0] <= now
        ):
            self.tickets.popitem(last=False)
        ticket = secrets.token_urlsafe(32)
        self.tickets[ticket] = (now + 30, session)
        return {"ticket": ticket}

    async def authorize(self, ws: WebSocket, session: str | None) -> bool:
        """Check Origin before spending a ticket. Never echo it in the response."""
        if not self._origin_ok(ws):
            await ws.close(code=4403)
            return False
        protocols = ws.scope.get("subprotocols", [])
        if (
            len(protocols) == 2
            and protocols[0] == _PROTOCOL
            and protocols[1].startswith("ticket.")
        ):
            record = self.tickets.pop(protocols[1][7:], None)
            if record and record[0] > time.monotonic() and record[1] == session:
                ws.state.browser_protocol = _PROTOCOL
                return True
        elif self._authenticated(ws):
            return True
        await ws.close(code=4401)
        return False
