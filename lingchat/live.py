"""A replaceable viewer for work owned by the server, with atomic live replay."""

from __future__ import annotations

import asyncio
import re
from collections import deque
from collections.abc import Awaitable, Callable
from typing import Any
from uuid import uuid4

from fastapi import WebSocket, WebSocketDisconnect
from lingcore.background import BackgroundInbox, BackgroundInput

from lingchat.mobile_stream import mobile_frame
from lingchat.steering import Instruction, Steering


async def pump_background(
    current: Callable[[], BackgroundInbox | None],
    idle: asyncio.Event,
    deliver: Callable[[BackgroundInput], Awaitable[None]],
) -> None:
    """Serialize monitor turns with user turns and survive Agent replacement."""
    while (inbox := current()) is not None:
        await inbox.wait()
        # Batch bursts and give an arriving user message the first turn.
        await asyncio.sleep(0.1)
        await idle.wait()
        if inbox is not current():
            continue
        if inbox.closed:
            return
        incoming = inbox.take()
        if incoming is not None:
            await deliver(incoming)


class LiveChannel:
    def __init__(self, ws: WebSocket) -> None:
        self.ws: WebSocket | None = ws
        self.viewer: WebSocket | None = ws
        self.lock = asyncio.Lock()
        self.history: dict[str, Any] | None = None
        self.command: str | None = None
        self.turn_id: str | None = None
        self.steering = Steering(self)
        self.frames: list[dict[str, Any]] = []
        # Session-local and independent of the transcript. Commands such as
        # /compact have no stored user message. Never retain the request body.
        self._accepted: deque[str] = deque(maxlen=32)

    def accepted(self, ident: str) -> bool:
        return ident in self._accepted

    async def steered(self, item: Instruction) -> None:
        """The staged user row replaces the discarded, incomplete stream."""
        self.turn_id = item.client_id
        self._accepted.append(item.client_id)
        await self.send(
            {
                "type": "steer_started",
                "client_id": item.client_id,
                "history": self.history,
            }
        )

    async def new_input(self, msg: dict[str, Any], *, busy: bool) -> bool:
        """A duplicate is already accepted. Reject other inputs before parsing
        uploads so a bad second message cannot end the active turn.
        """
        ident = msg.get("client_id")
        if "client_id" in msg and (
            not isinstance(ident, str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", ident)
        ):
            await self.send({"type": "error", "message": "Invalid client_id"})
        elif ident in self._accepted:
            await self.receipt(msg, accepted=True)
        elif busy:
            await self.receipt(msg, accepted=False)
            await self.send({"type": "turn_busy"})
            return False
        elif not isinstance(msg.get("text", ""), str):
            await self.receipt(msg, accepted=False)
            await self.send({"type": "error", "message": "text must be a string"})
        else:
            return True
        if not busy:
            await self.send({"type": "turn_end"})
        return False

    async def receipt(self, msg: dict[str, Any], *, accepted: bool) -> None:
        """Acknowledge admission before the first stream frame, never completion."""
        ident = msg.get("client_id")
        if msg.get("type") != "user" or ident is None:
            return
        if accepted and ident not in self._accepted:
            self._accepted.append(ident)
            if self.history is not None and not self.command:
                self.turn_id = ident
        await self.send(
            {
                "type": "delivery",
                "client_id": ident,
                "state": "sent" if accepted else "failed",
            }
        )

    def begin(self, history: dict[str, Any], *, command: str | None = None) -> None:
        self.history = history
        self.command = command
        self.turn_id = None if command else uuid4().hex
        self.frames = []

    def detach(self, ws: WebSocket) -> None:
        # A late disconnect from an old socket must not detach its replacement.
        if self.ws is ws:
            self.ws = None
        if self.viewer is ws:
            self.viewer = None

    async def _send(self, wire: dict[str, Any]) -> None:
        ws = self.ws
        if ws is None:
            return
        if getattr(getattr(ws, "state", None), "mobile", False):
            # Project before serializing, for both HTTPS and encrypted viewers.
            # Never replace the full snapshot needed by a later desktop viewer.
            session, cursor = ws.scope.get("lingchat.history", (None, None))
            projected = mobile_frame(wire, session, cursor)
            if projected is None:
                return
            wire = projected
        try:
            # A viewer which stops reading must not stall the agent indefinitely.
            async with asyncio.timeout(5):
                await ws.send_json(wire)
        except (WebSocketDisconnect, OSError, RuntimeError, TimeoutError):
            self.detach(ws)

    async def attach(
        self,
        ws: WebSocket,
        hello: Callable[[], dict[str, Any]],
        history: Callable[[], dict[str, Any]],
        approvals: Callable[[], list[dict[str, Any]]],
    ) -> None:
        async with self.lock:
            self.ws = ws
            self.viewer = ws
            # Snapshot and subsequent sends share this lock: no missing or
            # duplicated deltas between history replay and the live stream.
            await self._send(
                {
                    **hello(),
                    "turn_id": self.turn_id,
                    **(
                        {"queued_steer": self.steering.queued.wire()}
                        if self.steering.queued
                        else {}
                    ),
                    **({"active_command": self.command} if self.command else {}),
                    **(
                        {"last_client_id": self._accepted[-1]} if self._accepted else {}
                    ),
                    **(
                        {"recent_client_ids": list(self._accepted)}
                        if len(self._accepted) > 1
                        else {}
                    ),
                    "history": self.history if self.history is not None else history(),
                    "replay": list(self.frames),
                    "running": self.history is not None,
                    "approvals": approvals(),
                }
            )

    async def send(
        self,
        wire: dict[str, Any],
        *,
        record: Callable[[dict[str, Any]], None] | None = None,
        replay: bool = False,
        end_turn: bool = False,
    ) -> None:
        async with self.lock:
            if wire["type"] in {"monitor", "edit_accepted"} and self.turn_id:
                wire = {**wire, "turn_id": self.turn_id}
            if record is not None:
                record(wire)
            if replay and self.history is not None:
                # Keep only one turn's stream, coalescing token-sized deltas.
                key = "delta" if "delta" in wire else "text"
                if (
                    wire["type"] in {"text", "thinking"}
                    and wire.keys() == {"type", key}
                    and self.frames
                    and self.frames[-1].keys() == wire.keys()
                    and self.frames[-1]["type"] == wire["type"]
                ):
                    self.frames[-1][key] += wire[key]
                else:
                    self.frames.append(dict(wire))
            if end_turn:
                # A client may have missed the separate delivery frame.
                # Only an exact ID match confirms an outstanding submission.
                if self._accepted:
                    wire = {**wire, "last_client_id": self._accepted[-1]}
                self.history = None
                self.turn_id = None
                self.command = None
                self.frames = []
            await self._send(wire)
