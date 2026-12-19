"""Authenticated owner inbox shared by the two browser clients."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any, Literal

from fastapi import HTTPException
from lingcore.config import AgentProfile
from lingcore.errors import ToolError
from pydantic import BaseModel, ConfigDict, Field

from lingchat.live import LiveChannel


class InboxAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    action: Literal["read", "read_all", "clear"]
    id: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")


def inbox(profile: AgentProfile, change: InboxAction | None = None) -> dict[str, Any]:
    if getattr(profile, "home", None) is None:
        raise HTTPException(404, "This profile has no home inbox")
    from lingcore.home import state
    from lingcore.home.scheduler import context

    ctx = context(profile)
    try:
        # Released LingCore 0.7.3 only offers the read-only inbox API.
        if not hasattr(state, "inbox_page"):
            if change:
                raise HTTPException(409, "Inbox actions require a newer LingCore")
            return {"notifications": state.local_inbox(ctx)}
        if change:
            if (change.action == "read") != (change.id is not None):
                raise HTTPException(422, "Specify an id only for read")
            state.mark_inbox(ctx, change.id, clear=change.action == "clear")
        rows, unread = state.inbox_page(ctx)
        return {"notifications": rows, "unread": unread}
    except ToolError as exc:
        raise HTTPException(409, str(exc)) from exc


async def _watch(profile: AgentProfile, channel: LiveChannel) -> None:
    # An external Home process can write this SQLite store. Publish only
    # state changes, outside chat history, and let REST fetch the message text.
    from lingcore.home import state as home_state

    if not hasattr(home_state, "inbox_status"):
        return
    ctx = home_state.context(profile)
    previous = None
    while True:
        await asyncio.sleep(2)
        try:
            state = await asyncio.to_thread(home_state.inbox_status, ctx)
        except ToolError:
            continue
        if state != previous and (previous is not None or state[0]):
            await channel.send({"type": "home_inbox", "unread": state[1]})
        previous = state


@asynccontextmanager
async def watch_inbox(
    profile: AgentProfile | None, channel: LiveChannel
) -> AsyncIterator[None]:
    if not getattr(profile, "home", None) or profile is None:
        yield
        return
    watcher = asyncio.create_task(_watch(profile, channel))
    try:
        yield
    finally:
        watcher.cancel()
        await asyncio.gather(watcher, return_exceptions=True)
