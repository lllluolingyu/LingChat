"""Validate browser and mobile messages before ordinary turn admission."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from lingcore.message import UserInput
from pydantic import ValidationError

from lingchat.live import LiveChannel
from lingchat.protocol import _validate_attachments


async def accept_user(
    channel: LiveChannel,
    msg: dict[str, Any],
    spawn_turn: Callable[[UserInput], bool],
    *,
    busy: bool,
    mobile: bool,
) -> None:
    if not await channel.new_input(msg, busy=busy):
        return
    text = msg.get("text", "")
    try:
        attachments = _validate_attachments(msg.get("attachments"))
        # UserInput re-validates the *aggregate* (count + total
        # decoded size); pydantic's ValidationError subclasses
        # ValueError, so an over-limit batch is refused here as a
        # per-turn error instead of killing the socket.
        incoming = (
            UserInput(text=text, attachments=attachments)
            if text.strip() or attachments
            else None
        )
    except ValueError as e:
        await channel.receipt(msg, accepted=False)
        detail = (
            "Check the file types and total attachment size."
            if isinstance(e, ValidationError)
            else str(e)
        )
        await channel.send({"type": "error", "message": f"attachment error: {detail}"})
        await channel.send({"type": "turn_end"})
        return
    if incoming is None:
        if "client_id" in msg:
            await channel.receipt(msg, accepted=False)
            await channel.send({"type": "turn_end"})
    else:
        # Launch as a tracked task so confirm replies can still be
        # read concurrently while the server owns the running work.
        accepted = spawn_turn(incoming)
        await channel.receipt(msg, accepted=accepted)
        if not accepted:
            await channel.send({"type": "turn_busy"})
        elif "client_id" not in msg and attachments and mobile:
            await channel.send({"type": "upload_accepted"})
