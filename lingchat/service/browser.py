"""Single-use loopback entry for a service with no interactive terminal."""

from __future__ import annotations

import secrets
import time

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import RedirectResponse


class BrowserLink:
    def __init__(self, port: int) -> None:
        self.authority = f"127.0.0.1:{port}"
        self._ticket = ""
        self._until = 0.0

    def issue(self) -> str:
        self._ticket = secrets.token_urlsafe(32)
        self._until = time.monotonic() + 30
        return f"http://{self.authority}/_open/{self._ticket}"

    def install(self, app: FastAPI) -> None:
        @app.get("/_open/{ticket}", include_in_schema=False)
        async def enter(ticket: str, request: Request) -> RedirectResponse:
            if (
                not request.client
                or request.client.host != "127.0.0.1"
                or request.headers.get("host") != self.authority
                or time.monotonic() >= self._until
                or not secrets.compare_digest(ticket.encode(), self._ticket.encode())
            ):
                raise HTTPException(
                    404, "This link is unavailable. Run lingchat service open again."
                )
            self._ticket = ""
            self._until = 0
            # The browser scrubs the fragment. The launch credential never
            # travels in the OS browser invocation, HTTP path or access log.
            return RedirectResponse("/#token=" + app.state.auth_token, status_code=303)
