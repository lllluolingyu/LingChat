# Adapted from LingChat. Copyright LingChat contributors; Apache-2.0.
"""Drive one AgentGUI backend and its replaceable browser connection."""

from __future__ import annotations

import asyncio
import time
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import aclosing
from typing import Any, cast

from fastapi import WebSocket
from lingcore.background import BackgroundInput
from lingcore.config import AgentProfile
from lingcore.errors import ConfigError
from lingcore.events import AgentEvent
from lingcore.media_types import (
    FILE_MAX_BYTES,
    IMAGE_MAX_BYTES,
    MAX_ATTACHMENTS,
    TOTAL_ATTACHMENT_MAX_BYTES,
)

from lingchat.editing import EditRejected
from lingchat.home import watch_inbox
from lingchat.live import LiveChannel, pump_background
from lingchat.model_selection import choose_start, picker, select_model
from lingchat.steering import Instruction

from .attachments import InvalidInput, display_turns, user_row, validate_attachments
from .backends._errors import public_error
from .backends.base import AgentBackend, NativeEventBackend, UserTurn
from .backends.lingcore_backend import LingCoreBackend, event_frame
from .protocol import (
    STATUS_FRAMES,
    ApprovalRequest,
    Decision,
    Frame,
    decision,
    frame,
)
from .store import SessionRecord, Store
from .usage import TurnClock

# Streaming deltas are persisted in batches instead of one commit per token.
_DELTA_FLUSH_SECONDS = 1.0


class ChatConnection:
    def __init__(
        self, ws: WebSocket, rec: SessionRecord, store: Store, backend: AgentBackend
    ) -> None:
        self.session, self.store, self.backend = rec, store, backend
        self.channel = LiveChannel(ws)
        self.seq: int | None = None
        self._live_edit: dict[str, Any] | None = None
        self.turn_task: asyncio.Task[None] | None = None
        self.pending: dict[str, asyncio.Future[Decision]] = {}
        self.requests: dict[str, ApprovalRequest] = {}
        self.closed = False
        self.stopping = False
        self.forking = False
        self.selecting = False
        self.terminal = False
        self.started = False
        self.transient: list[dict[str, Any]] = []
        self.buffered: dict[str, Any] | None = None
        self.flushed_at = 0.0
        self.clock: TurnClock | None = None
        self.idle = asyncio.Event()
        self.idle.set()
        self.background_task: asyncio.Task[None] | None = None
        self.native = backend if isinstance(backend, NativeEventBackend) else None
        self.native_task: asyncio.Task[None] | None = None
        self.native_responding = False
        self.native_waiting = False
        self.native_ready = asyncio.Event()
        self.native_ready.set()

    def mark_idle(self, _task: object = None) -> None:
        if not self.busy:
            self.idle.set()

    async def background_turn(self, incoming: BackgroundInput) -> None:
        await self.input({"type": "user", "text": incoming.text}, background=True)

    @property
    def busy(self) -> bool:
        return (
            self.forking
            or self.channel.steering.queued is not None
            or self.selecting
            or self.stopping
            or self.native_responding
            or self.native_waiting
            or not self.native_ready.is_set()
            or bool(self.native and self.native.busy)
            or bool(self.turn_task and not self.turn_task.done())
        )

    async def send(
        self,
        value: Frame | ApprovalRequest | dict[str, Any],
        *,
        transcript: bool = False,
    ) -> None:
        wire = value if isinstance(value, dict) else value.to_wire()
        await self.channel.send(
            wire,
            record=self.record if transcript else None,
            replay=transcript and wire["type"] != "approval",
            end_turn=wire["type"] == "turn_end",
        )

    def record(self, wire: dict[str, Any]) -> None:
        """Keep a transcript frame without sending it."""
        if self.seq is not None:
            self.persist(wire)
        if wire["type"] in STATUS_FRAMES:
            self.transient.append(wire)
        if self.clock:
            # A backend that measures its own turns (LingCore) supersedes this.
            if wire["type"] == "timing":
                self.clock = None
            else:
                self.clock.observe(wire)

    def persist(self, wire: dict[str, Any]) -> None:
        if wire["type"] in {"text", "thinking"} and wire.keys() == {"type", "delta"}:
            if self.buffered and self.buffered["type"] == wire["type"]:
                self.buffered["delta"] += wire["delta"]
            else:
                self.flush()
                self.buffered = dict(wire)
            if time.monotonic() - self.flushed_at >= _DELTA_FLUSH_SECONDS:
                self.flush()
            return
        self.flush()
        assert self.seq is not None
        self.store.append_frame(self.session.id, self.seq, wire)

    def flush(self) -> None:
        if self.buffered is not None and self.seq is not None:
            self.store.append_frame(self.session.id, self.seq, self.buffered)
        self.buffered = None
        self.flushed_at = time.monotonic()

    async def approve(self, request: ApprovalRequest) -> Decision:
        if self.closed or self.stopping or self.channel.steering.queued:
            return "deny"
        future: asyncio.Future[Decision] = asyncio.get_running_loop().create_future()
        self.pending[request.id] = future
        # Time spent waiting on the user is not generation time.
        clock = self.clock
        if clock:
            clock.hold()

        def register(wire: dict[str, Any]) -> None:
            self.requests[request.id] = request
            self.record(wire)

        try:
            await self.channel.send(request.to_wire(), record=register)
            answer = await future
            return answer if answer in request.options else "deny"
        finally:
            if clock:
                clock.release()
            self.pending.pop(request.id, None)
            self.requests.pop(request.id, None)

    def deny_pending(self) -> None:
        for future in self.pending.values():
            if not future.done():
                future.set_result("deny")

    async def start(self) -> None:
        await self.backend.start(self.session, self.approve)
        self.started = True
        if self.native:
            self.native_task = asyncio.create_task(self.receive_native())
        self.background_task = asyncio.create_task(
            pump_background(
                lambda: getattr(self.backend, "background", None),
                self.idle,
                self.background_turn,
            )
        )

    async def receive_native(self) -> None:
        """Persist native responses independently of user input and viewers."""
        assert self.native
        try:
            async for outgoing in self.native.events():
                # An immediate response must follow its accepted user row.
                await self.native_ready.wait()
                if outgoing.type == "response_start":
                    self.native_responding = True
                    self.idle.clear()
                    self.terminal = False
                    self.seq = self.store.next_seq(self.session.id)
                    self.store.put_turn(self.session.id, self.seq, "assistant", [])
                    origin = outgoing.data.get("origin", {})
                    if origin.get("kind") != "human":
                        self.store.append_frame(
                            self.session.id,
                            self.seq,
                            frame(
                                "notice",
                                level="info",
                                source="claude_event",
                                origin=origin,
                                text="Claude background response",
                            ).to_wire(),
                        )
                    self.clock = TurnClock()
                    self.transient = []
                    self.channel.begin(self.history())
                    await self.send(frame("monitor", history=self.channel.history))
                elif outgoing.type == "response_end":
                    origin = outgoing.data.get("origin")
                    if not origin or origin.get("kind") == "human":
                        self.native_waiting = False
                    await self.finish()
                    self.native_responding = False
                    if self.native_waiting:
                        self.channel.begin(self.history())
                        await self.send(frame("monitor", history=self.channel.history))
                    self.mark_idle()
                elif self.native_responding:
                    if outgoing.type in {"final", "error", "cancelled"}:
                        self.terminal = True
                    await self.send(outgoing, transcript=True)
                else:
                    # A lifecycle notification need not start a model response.
                    # Save it as a note and publish an idle snapshot so an older
                    # HTTP transcript reload cannot erase it.
                    seq = self.store.next_seq(self.session.id)
                    self.store.put_turn(
                        self.session.id, seq, "assistant", [outgoing.to_wire()]
                    )
                    history = self.history()
                    if self.native_waiting:
                        self.channel.begin(history)
                    await self.send(
                        frame("monitor", history=history, running=self.native_waiting)
                    )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            await self.send(frame("error", message=public_error(exc)), transcript=True)
        finally:
            if self.native_responding or self.native_waiting:
                self.native_waiting = False
                await self.finish()
                self.native_responding = False
            self.mark_idle()

    def hello(
        self, *, home_inbox: bool, models: dict[str, Any] | None
    ) -> dict[str, Any]:
        return frame(
            "hello",
            can_steer=isinstance(self.backend, LingCoreBackend)
            and callable(getattr(self.backend.agent, "request_steer", None)),
            session=self.session.id,
            backend=self.session.backend,
            command_grants=len(getattr(self.backend, "grants", ())),
            model=self.session.model_label,
            picker=models,
            native_model=self.session.native_model,
            workspace=self.session.workspace,
            autonomy=self.session.autonomy,
            title=self.session.title,
            temporary=self.store.temporary
            or (
                isinstance(self.backend, LingCoreBackend)
                and self.backend.native is None
            ),
            capabilities=self.backend.capabilities.to_wire(),
            home_inbox=home_inbox,
            commands=getattr(self.backend, "commands_metadata", lambda: [])(),
            limits={
                "max_attachments": MAX_ATTACHMENTS,
                "image_max_bytes": IMAGE_MAX_BYTES,
                "file_max_bytes": FILE_MAX_BYTES,
                "total_max_bytes": TOTAL_ATTACHMENT_MAX_BYTES,
            },
        ).to_wire()

    def history(self) -> dict[str, Any]:
        if self._live_edit is not None:
            return self._live_edit
        self.flush()
        return {"turns": display_turns(self.store.turns(self.session.id))}

    async def finish(self, *, handoff: bool = False) -> None:
        self.deny_pending()
        # Recorded before reconcile, so a backend that rebuilds its turns from
        # native history keeps it; sent after, so a dead socket cannot skip that.
        timing = self.clock.finish() if self.clock else None
        self.clock = None
        if timing:
            self.record(timing)
        self.flush()
        self.backend.reconcile(self.transient)
        if timing:
            await self.send(timing)
        if not handoff:
            if grants := getattr(self.backend, "grants", None):
                await self.send(frame("command_grants", count=len(grants)))
            await self.send(frame("turn_end"))
        self.seq = None
        self.transient = []

    async def run(
        self,
        stream: AsyncIterator[Frame],
        *,
        edit_history: list[dict[str, Any]] | None = None,
        monitor: str | None = None,
    ) -> None:
        try:
            async with aclosing(cast(AsyncGenerator[Frame, None], stream)):
                if monitor is not None:
                    await self.send(
                        frame("monitor", text=monitor, history=self.channel.history)
                    )
                async for outgoing in stream:
                    if edit_history is not None and outgoing.type == "edit_accepted":
                        self._live_edit = {"turns": edit_history}
                        self.channel.begin(self._live_edit)
                        edit_history = None
                    if outgoing.type in {"final", "error", "cancelled"}:
                        self.terminal = True
                    if outgoing.type == "error":
                        self.channel.steering.failed()
                    await self.send(outgoing, transcript=True)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.channel.steering.failed()
            if edit_history is not None:
                # No turn began. Neither a rejection nor a fabricated timing
                # frame belongs on the original user row or reconnect snapshot.
                self.clock = None
                message = str(exc) if isinstance(exc, EditRejected) else "Edit failed."
                await self.send(frame("edit_rejected", message=message))
            else:
                await self.send(
                    frame("error", message=public_error(exc)), transcript=True
                )
        finally:
            self._live_edit = None
            if (
                not self.stopping
                and edit_history is None
                and not self.channel.steering.queued
            ):
                await self.finish()

    async def _settle_steer(self, events: list[AgentEvent]) -> None:
        for event in events:
            await self.send(event_frame(event), transcript=True)
        await self.finish(handoff=True)

    async def _follow_up(self, item: Instruction) -> None:
        if self.closed or self.busy:
            raise RuntimeError("Could not start the queued turn")
        await self.input({"type": "user", **item.wire()}, follow_up=item)

    async def stop(self) -> None:
        if isinstance(self.backend, LingCoreBackend) and self.backend.agent is not None:
            if await self.channel.steering.stop(self.backend.agent):
                return
        if self.native:
            if not self.native_responding and not self.native.busy:
                if not self.closed:
                    await self.send(frame("stop_ignored"))
                return
            self.stopping = True
            self.deny_pending()
            try:
                for outgoing in await self.backend.stop():
                    await self.send(outgoing, transcript=True)
                failed = bool(getattr(self.backend, "closed", False))
                if self.native_responding or (self.native_waiting and failed):
                    if failed:
                        self.native_waiting = False
                    await self.finish()
                    self.native_responding = False
                if failed and self.native_task:
                    self.native_task.cancel()
                    await asyncio.gather(self.native_task, return_exceptions=True)
            finally:
                self.stopping = False
                self.mark_idle()
            return
        task = self.turn_task
        if not task or task.done() or self.terminal:
            if not self.closed:
                await self.send(frame("stop_ignored"))
            return
        self.stopping = True
        self.idle.clear()
        self.deny_pending()
        try:
            # Backends drain their terminal response, or cancel and finalize their
            # native checkpoint, before this connection emits the single turn_end.
            frames = await self.backend.stop()
            if not task.done():
                task.cancel()  # includes Stop before run() acquired its checkpoint
            await asyncio.gather(task, return_exceptions=True)
            for outgoing in frames:
                await self.send(outgoing, transcript=True)
            await self.finish()
        finally:
            self.stopping = False
            self.mark_idle()

    async def input(
        self,
        msg: dict[str, Any],
        *,
        background: bool = False,
        follow_up: Instruction | None = None,
    ) -> None:
        kind = msg.get("type")
        if kind == "steer":
            agent = (
                self.backend.agent
                if isinstance(self.backend, LingCoreBackend)
                else None
            )
            await self.channel.steering.request(
                msg,
                agent=agent,
                driver=self.turn_task,
                blocked=self.closed
                or self.stopping
                or self.terminal
                or bool(self.pending),
                settle=self._settle_steer,
                launch=self._follow_up,
                idle=self.idle,
            )
            return
        if (
            kind == "clear_command_grants"
            and (grants := getattr(self.backend, "grants", None)) is not None
        ):
            grants.clear()
            await self.send(frame("command_grants", count=0))
            return
        if kind == "approval_response":
            ident = msg.get("id")
            pending = self.pending.get(ident) if isinstance(ident, str) else None
            if pending and ident in self.requests and not pending.done():
                pending.set_result(decision(msg.get("decision")))
            return
        if kind == "stop":
            await self.stop()
            return
        if kind == "select_model" and self.session.backend == "lingcore":
            agent = getattr(self.backend, "agent", None)
            if self.busy:
                await self.send(await select_model(agent, msg, busy=True))
                return
            self.selecting = True
            self.idle.clear()
            try:
                await self.send(await select_model(agent, msg, busy=False))
            finally:
                self.selecting = False
                self.mark_idle()
            return
        if kind not in {"user", "edit"}:
            await self.send(frame("error", message="unknown client message"))
            return
        if kind == "user":
            if not await self.channel.new_input(msg, busy=self.busy):
                return
        elif self.busy:
            await self.send(
                frame("edit_rejected", message="wait for or stop the current turn")
            )
            return
        try:
            text = msg.get("text", "")
            if not isinstance(text, str):
                raise InvalidInput("text must be a string")
            control = (
                None
                if background
                else getattr(self.backend, "session_command", lambda _: None)(text)
            )
            if kind == "edit":
                if control:
                    raise InvalidInput("Send session commands as a new message.")
                seq = msg.get("seq")
                if not self.backend.capabilities.edit_regenerate:
                    raise InvalidInput("this backend does not support edit/regenerate")
                if type(seq) is not int or seq < 0:
                    raise InvalidInput("invalid message sequence")
                history = display_turns(
                    [t for t in self.store.turns(self.session.id) if t["seq"] <= seq]
                )
                if not history or history[-1]["seq"] != seq:
                    raise InvalidInput("invalid message sequence")
                user = next(
                    (f for f in history[-1]["frames"] if f["type"] == "user"), None
                )
                if (
                    not user
                    or user.get("name")
                    or (not text.strip() and not user.get("attachments"))
                ):
                    raise InvalidInput(
                        "select a nonempty, ordinary user message to edit"
                    )
                # Live replay owns the edited row until the native backend
                # refreshes the display cache. Never append to the old row.
                history[-1]["frames"] = [{**user, "text": text}]
                self.seq = None
                stream = self.backend.edit(seq, text)
            elif control:
                # A session control has no native user or assistant row.
                self.seq = None
                stream = self.backend.run_turn(
                    UserTurn(text, validate_attachments(msg.get("attachments")))
                )
                history = display_turns(self.store.turns(self.session.id))
            else:
                attachments = validate_attachments(msg.get("attachments"))
                if not text.strip() and not attachments:
                    raise InvalidInput("a message cannot be empty")
                for attachment in attachments:
                    allowed = (
                        self.backend.capabilities.images
                        if attachment.kind == "image"
                        else self.backend.capabilities.files
                    )
                    if not allowed:
                        raise InvalidInput(
                            f"{self.session.backend} does not support {attachment.kind} attachments"
                        )
                if self.native:
                    # History is also served over HTTP. Never publish a user
                    # row while the native process can still reject the write.
                    self.native_ready.clear()
                    try:
                        await self.native.submit(UserTurn(text, attachments))
                    except (ValueError, TypeError):
                        raise
                    except Exception as exc:
                        raise InvalidInput("Native backend submission failed") from exc
                    finally:
                        self.native_ready.set()
                seq = self.store.next_seq(self.session.id)
                row = user_row(
                    seq,
                    text,
                    attachments,
                    background,
                    pending=isinstance(self.backend, LingCoreBackend),
                )
                if isinstance(self.backend, LingCoreBackend):
                    # Only the live channel owns pending input. The accepted
                    # user row and title are derived from LingCore after admission.
                    self.seq = None
                    history = display_turns(self.store.turns(self.session.id))
                    history.append(row)
                else:
                    self.store.put_turn(self.session.id, seq, "user", row["frames"])
                    if self.native:
                        self.native_waiting = True
                        self.channel.begin(self.history())
                        if self.session.title == "New chat":
                            self.session.title = (text.strip() or "Attachments")[:80]
                            self.store.save(self.session)
                        await self.channel.receipt(msg, accepted=True)
                        return
                    # Separate assistant row keeps replay and message sequence semantics clear.
                    self.seq = seq + 1
                    self.store.put_turn(self.session.id, self.seq, "assistant", [])
                    if self.session.title == "New chat" and not background:
                        self.session.title = (text.strip() or "Attachments")[:80]
                        self.store.save(self.session)
                    history = display_turns(self.store.turns(self.session.id)[:-1])
                stream = self.backend.run_turn(UserTurn(text, attachments, background))
            if kind != "edit":
                self.channel.begin({"turns": history}, command=control)
            self.terminal = False
            self.transient = []
            self.clock = None if control else TurnClock()
            self.idle.clear()
            self.turn_task = asyncio.create_task(
                self.run(
                    stream,
                    edit_history=history if kind == "edit" else None,
                    monitor=text if background else None,
                )
            )
            self.turn_task.add_done_callback(self.mark_idle)
            if follow_up:
                await self.channel.steered(follow_up)
            else:
                await self.channel.receipt(msg, accepted=True)
        except (ValueError, TypeError) as exc:
            if follow_up:
                raise
            await self.channel.receipt(msg, accepted=False)
            await self.send(
                frame(
                    "edit_rejected" if kind == "edit" else "error",
                    message=str(exc)
                    if isinstance(exc, InvalidInput)
                    else public_error(exc),
                )
            )
            if kind == "user":
                await self.send(frame("turn_end"))

    async def serve(
        self, ws: WebSocket, *, inbox_profile: AgentProfile | None = None
    ) -> None:
        while not self.started:
            try:
                await self.start()
            except ConfigError as exc:
                if (
                    not isinstance(self.backend, LingCoreBackend)
                    or self.backend.agent is not None
                    or not hasattr(self.backend, "profile")
                ):
                    raise
                self.backend.start_model = await choose_start(
                    ws, self.session.id, self.backend.profile, exc
                )
        models = (
            await picker(getattr(self.backend, "agent", None))
            if self.session.backend == "lingcore"
            else None
        )
        await self.channel.attach(
            ws,
            lambda: self.hello(
                home_inbox=getattr(inbox_profile, "home", None) is not None,
                models=models,
            ),
            self.history,
            lambda: [
                request.to_wire()
                for ident, request in self.requests.items()
                if ident in self.pending and not self.pending[ident].done()
            ],
        )
        async with watch_inbox(inbox_profile, self.channel):
            await self._receive(ws)

    async def _receive(self, ws: WebSocket) -> None:
        while not self.closed and self.channel.viewer is ws:
            try:
                msg = await ws.receive_json()
            except ValueError:
                await self.send(frame("error", message="invalid JSON message"))
                continue
            if self.channel.viewer is not ws:
                break
            if isinstance(msg, dict):
                await self.input(msg)
            else:
                await self.send(frame("error", message="message must be an object"))

    async def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        if self.background_task is not None:
            self.background_task.cancel()
            await asyncio.gather(self.background_task, return_exceptions=True)
        self.deny_pending()
        try:
            await self.stop()
        finally:
            task = self.turn_task
            if task and not task.done():
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            try:
                self.flush()
            finally:
                try:
                    await self.backend.close()
                finally:
                    if self.native_task:
                        self.native_task.cancel()
                        await asyncio.gather(self.native_task, return_exceptions=True)
