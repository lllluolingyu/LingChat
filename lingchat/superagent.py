"""Authenticated needs-person endpoints, sharing the superagent's domain engine."""

from __future__ import annotations

from typing import Any, Callable

from fastapi import Depends, HTTPException
from lingcore.errors import ToolError
from lingcore.superagent.panel import Panel
from pydantic import BaseModel, ConfigDict, Field


class PanelAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: str
    token: str = Field(default="", max_length=100)
    text: str = Field(default="", max_length=20000)


def install_panel(
    app: Any, profile: Any, authenticate: Callable[..., Any], *, authenticated: bool
) -> None:
    @app.get("/api/superagent", dependencies=[Depends(authenticate)])
    async def status() -> Any:
        if not authenticated:
            raise HTTPException(403, "The superagent panel requires authentication")
        if profile.superagent is None:
            return {"enabled": False, "tickets": []}
        try:
            return {"enabled": True, **Panel(profile).snapshot()}
        except ToolError as exc:
            raise HTTPException(409, str(exc)) from None

    @app.post(
        "/api/superagent/tickets/{ticket_id}", dependencies=[Depends(authenticate)]
    )
    async def action(ticket_id: str, action: PanelAction) -> Any:
        if not authenticated:
            raise HTTPException(403, "The superagent panel requires authentication")
        try:
            Panel(profile).action(
                ticket_id, action.kind, token=action.token, text=action.text
            )
            return {"ok": True}
        except ToolError as exc:
            raise HTTPException(409, str(exc)) from None
