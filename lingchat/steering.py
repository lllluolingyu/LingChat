"""One explicit follow-up at a complete LingCore turn boundary.

The socket reader never waits for a running tool. A session-owned task joins
the driver and finalizes it exactly once, including when the viewer detaches.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from lingcore.agent import Agent
from lingcore.events import AgentEvent, Error, TurnCancelled

if TYPE_CHECKING:
    from lingchat.live import LiveChannel


@dataclass(frozen=True, slots=True)
class Instruction:
    client_id: str
    text: str

    def wire(self) -> dict[str, str]:
        return {"client_id": self.client_id, "text": self.text}


Settle = Callable[[list[AgentEvent]], Awaitable[None]]
Launch = Callable[[Instruction], Awaitable[None]]


class Steering:
    def __init__(self, channel: LiveChannel) -> None:
        self.channel = channel
        self.queued: Instruction | None = None
        self._returning = False
        self._worker: asyncio.Task[None] | None = None

    async def request(
        self,
        msg: dict[str, Any],
        *,
        agent: Agent | None,
        driver: asyncio.Task[None] | None,
        blocked: bool,
        settle: Settle,
        launch: Launch,
        idle: asyncio.Event,
    ) -> None:
        ident = msg.get("client_id")
        text = msg.get("text")
        if not isinstance(ident, str) or not re.fullmatch(
            r"[A-Za-z0-9_-]{1,64}", ident
        ):
            await self.channel.send({"type": "steer_rejected"})
            return
        if self.queued and self.queued.client_id == ident:
            await self.channel.send({"type": "steer_queued", **self.queued.wire()})
            return
        if self.channel.accepted(ident):
            await self.channel.send({"type": "steer_received", "client_id": ident})
            return
        if (
            blocked
            or agent is None
            or not callable(getattr(agent, "request_steer", None))
            or driver is None
            or driver.done()
            or self.queued is not None
            or self.channel.command is not None
            or self.channel.turn_id is None
            or msg.get("turn_id") != self.channel.turn_id
            or msg.keys() - {"type", "text", "turn_id", "client_id"}
            or not isinstance(text, str)
            or not text.strip()
            or len(text) > 30_000
            or agent.session_command(text)
        ):
            await self.channel.send({"type": "steer_rejected", "client_id": ident})
            return
        # False can mean either a protected step or no active driver yet.
        # Only claim the slot after Core has recorded the request. A stale
        # steer must never wait indefinitely on a driver it didn't interrupt.
        if not agent.request_steer() and not agent.tool_ctx.steering.is_set():
            await self.channel.send({"type": "steer_rejected", "client_id": ident})
            return
        item = Instruction(ident, text)
        self.queued = item
        self._returning = False
        self._worker = asyncio.create_task(
            self._advance(item, agent, driver, settle, launch, idle)
        )
        await self.channel.send({"type": "steer_queued", **item.wire()})

    def failed(self) -> None:
        """A rejected input or failed turn cannot launch the next instruction."""
        if self.queued is not None:
            self._returning = True

    async def stop(self, agent: Agent) -> bool:
        """A Stop while queued owns the draft. The worker owns finalization."""
        if self.queued is None or self._worker is None:
            return False
        if not self._returning:
            self._returning = True
            if not agent.turn_pending_finalization:
                agent.cancel_turn()
        await asyncio.shield(self._worker)
        return True

    async def _advance(
        self,
        item: Instruction,
        agent: Agent,
        driver: asyncio.Task[None],
        settle: Settle,
        launch: Launch,
        idle: asyncio.Event,
    ) -> None:
        try:
            await asyncio.gather(driver, return_exceptions=True)
            events: list[AgentEvent] = []
            if agent.turn_pending_finalization:
                notices = agent.drain_plugin_notices()
                outcome = agent.finalize_cancelled_turn()
                events.extend(agent.drain_usage())
                events.extend(notices)
                events.append(outcome)
                if isinstance(outcome, Error) or (
                    isinstance(outcome, TurnCancelled) and not outcome.steered
                ):
                    self._returning = True
            elif driver.cancelled() or driver.exception() is not None:
                self._returning = True
            await settle(events)
            if not self._returning:
                # Launch stages the new user row and owns the next driver
                # synchronously, before sending any frames.
                self.queued = None
                await launch(item)
                return
        except Exception:
            logging.getLogger(__name__).error("Could not advance the steered turn")
        try:
            await self.channel.send({"type": "steer_returned", **item.wire()})
            await self.channel.send({"type": "turn_end"}, end_turn=True)
        finally:
            self.queued = None
            idle.set()
