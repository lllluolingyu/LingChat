"""Browser access to the local owner's delivered home notifications."""

from __future__ import annotations

from typing import Any

from fastapi import HTTPException
from lingcore.config import AgentProfile
from lingcore.errors import ToolError

try:
    from lingcore.errors import SessionBusyError
except ImportError:  # Older 0.7.x cores have no typed cross-process conflict.
    from lingcore.errors import SessionError

    class SessionBusyError(SessionError):  # type: ignore[no-redef]
        pass


def inbox(profile: AgentProfile) -> dict[str, Any]:
    if getattr(profile, "home", None) is None:
        raise HTTPException(404, "This profile has no home inbox")
    from lingcore.home.scheduler import context
    from lingcore.home.state import local_inbox

    try:
        return {"notifications": local_inbox(context(profile))}
    except ToolError as exc:
        raise HTTPException(409, str(exc)) from exc
