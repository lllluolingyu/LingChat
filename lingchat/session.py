"""Manage the agent, turns, and approvals for one browser session."""

from __future__ import annotations

import asyncio
import copy
import uuid
from collections.abc import Callable, Mapping
from contextlib import aclosing
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fastapi import WebSocket
from lingcore.agent import Agent
from lingcore.background import BackgroundInput
from lingcore.config import AgentProfile
from lingcore.errors import SessionError
from lingcore.events import (
    AgentEvent,
    Error,
    Final,
    PluginNotice,
    ToolCallStarted,
    TurnCancelled,
)
from lingcore.media_types import (
    FILE_MAX_BYTES,
    IMAGE_MAX_BYTES,
    MAX_ATTACHMENTS,
    TOTAL_ATTACHMENT_MAX_BYTES,
)
from lingcore.message import UserInput
from lingcore.plugins.commands import CommandCatalog
from lingcore.sessions import SessionStore
from lingcore.tools.builtin.shell import allowlist_pattern_for

from lingchat.home import watch_inbox
from lingchat.live import LiveChannel, pump_background
from lingchat.model_selection import picker, select_model
from lingchat.protocol import (
    _attachment_payloads,
    _event_to_msg,
    _replay_events,
    _stored_to_display,
    _validate_attachments,
)

# An optional zero-arg factory returning an LLMClient-shaped object. When given,
# each session uses it instead of building a real client — the seam tests use to
# drive the bridge with a scripted fake, and embedders can use to inject a
# custom backend.
LLMFactory = Callable[[], Any]


@dataclass(slots=True)
class _PendingConfirm:
    future: asyncio.Future[bool]
    command: str
    message: dict[str, Any]
    sent: bool = False


def shell_runner_label(tool_options: Mapping[str, Any]) -> str:
    """Describe the selected runner from raw, cross-version profile options.

    LingCore 0.2.x does not expose ``lingcore.sandbox``, so LingChat deliberately
    avoids importing sandbox models and reads only the stable options mapping.
    """
    run_shell = tool_options.get("run_shell")
    if not isinstance(run_shell, Mapping):
        return "host (unsandboxed)"
    sandbox = run_shell.get("sandbox")
    if not isinstance(sandbox, Mapping):
        return "host (unsandboxed)"
    backend = sandbox.get("backend")
    if backend == "bubblewrap":
        return "bubblewrap"
    if backend == "oci":
        runtime = sandbox.get("runtime")
        return f"oci: {runtime}" if runtime in {"docker", "podman"} else "oci"
    return "host (unsandboxed)"


class WebSession:
    """One server-owned Agent with a replaceable browser connection."""

    def __init__(
        self,
        ws: WebSocket,
        profile: AgentProfile,
        base_dir: Path,
        llm_factory: LLMFactory | None = None,
        store: SessionStore | None = None,
        session_id: str | None = None,
    ) -> None:
        self.channel = LiveChannel(ws)
        self._closed = False
        self.profile = profile
        self._base_dir = base_dir
        self._llm_factory = llm_factory
        # Per-session mutable options never leak into another conversation.
        # Copy only here, before Agent.from_profile injects live non-copyable
        # skill state into this dict.
        self._tool_options = copy.deepcopy(profile.tool_options)
        self._store = store
        self._session_id = session_id
        self.agent = self._build_agent()
        # One future per in-flight confirmation, keyed by a generated id, so two
        # simultaneous tool calls (parallel_tools) each get their own round-trip
        # and an approval is never misrouted to the wrong command.
        self._pending_confirms: dict[str, _PendingConfirm] = {}
        self._turn_shell_commands: set[str] = set()
        # process_start commands: command framing, never "allow this session"
        # (that writes run_shell's allowlist).
        self._turn_process_commands: set[str] = set()
        self._run_lock = asyncio.Lock()
        # Exactly one turn may be active. This makes Stop deterministic and
        # rejects accidental double-submits instead of silently queueing them.
        self._tasks: set[asyncio.Task[None]] = set()
        self._turn_task: asyncio.Task[None] | None = None
        self._turn_terminal = False
        self._stopping = False
        self._selecting = False
        self._idle = asyncio.Event()
        self._idle.set()
        self._background_task: asyncio.Task[None] | None = None

    def _build_agent(self, *, llm: Any = None) -> Agent:
        client = llm
        if client is None and self._llm_factory is not None:
            client = self._llm_factory()
        agent = Agent.from_profile(
            self.profile,
            confirm=self.confirm,
            base_dir=self._base_dir,
            tool_options=self._tool_options,
            llm=client,
            session_store=self._store,
            session_id=self._session_id,
        )
        agent.background.enabled = True
        agent.tool_ctx.supports_async_confirm = True
        if agent.tool_ctx.delegation is not None:
            agent.tool_ctx.delegation.broker.async_confirm = True
        return agent

    async def _background_turn(self, incoming: BackgroundInput) -> None:
        self.spawn_turn(incoming)

    async def confirm(self, command: str) -> bool:
        """Ask the browser to approve a command; await its click.

        Each call gets a unique id echoed back in the ``confirm_response`` so
        concurrent confirmations don't clobber one another's future.
        """
        if self._closed:
            return False
        loop = asyncio.get_running_loop()
        fut: asyncio.Future[bool] = loop.create_future()
        cid = uuid.uuid4().hex
        pattern = self._allowlist_pattern(command)
        # Only this turn's run_shell commands are shell prompts; anything else
        # (a non-public fetch, a skill activation) is a plain approval.
        process = command in self._turn_process_commands
        shell = not process and command in self._turn_shell_commands
        message: dict[str, Any] = {
            "type": "confirm",
            "id": cid,
            "command": command,
            "kind": "process" if process else "shell" if shell else "action",
        }
        if shell or process:
            message["runner"] = shell_runner_label(self._tool_options)
        if pattern is not None:
            message["allowlist_pattern"] = pattern
        pending = _PendingConfirm(fut, command, message)
        self._pending_confirms[cid] = pending
        try:
            await self.channel.send(
                message, record=lambda _: setattr(pending, "sent", True)
            )
            return await fut
        finally:
            self._pending_confirms.pop(cid, None)

    def _allowlist_pattern(self, command: str) -> str | None:
        if (
            command not in self._turn_shell_commands
            or command in self._turn_process_commands
        ):
            return None
        pattern = allowlist_pattern_for(command)
        return pattern or None

    def _pending_confirm(self, cid: str | None) -> _PendingConfirm | None:
        """Find a prompt by id, retaining the legacy sole-prompt fallback."""
        if cid is None:
            if len(self._pending_confirms) != 1:
                return None
            cid = next(iter(self._pending_confirms))
        return self._pending_confirms.get(cid)

    async def _resolve_confirm(
        self, cid: str | None, approved: bool, scope: object = "once"
    ) -> None:
        """Resolve a pending confirmation by id (or the sole one if no id)."""
        pending = self._pending_confirm(cid)
        if pending is None or pending.future.done():
            return
        if approved and scope == "session":
            pattern = self._allowlist_pattern(pending.command)
            added = False
            if pattern is not None:
                raw_options = self._tool_options.get("run_shell")
                if not isinstance(raw_options, dict):
                    raw_options = {}
                    self._tool_options["run_shell"] = raw_options
                patterns = raw_options.get("allow_patterns")
                if not isinstance(patterns, list):
                    patterns = []
                    raw_options["allow_patterns"] = patterns
                if pattern not in patterns:
                    patterns.append(pattern)
                    added = True
            await self._safe_send(
                {"type": "shell_allowlist", "pattern": pattern, "added": added}
            )
        pending.future.set_result(approved)

    def _resolve_input(self, incoming: UserInput) -> UserInput:
        if isinstance(incoming, BackgroundInput):
            return incoming
        catalog = getattr(self.agent, "commands", CommandCatalog())
        expanded = catalog.resolve(incoming.text, reserved=())
        if expanded is None:
            return incoming
        expanded.attachments = incoming.attachments
        return expanded

    def spawn_turn(self, incoming: UserInput) -> bool:
        """Launch one turn, refusing to queue behind an active turn."""
        if self._closed or self.busy:
            return False
        history = self.history()
        command = getattr(self.agent, "session_command", lambda _: None)(incoming)
        if not command:
            self._stage_user(history, incoming)
        self.channel.begin(history, command=command)
        self._idle.clear()
        task = asyncio.create_task(self._run_turn(self._resolve_input(incoming)))
        self._turn_task = task
        self._turn_terminal = False
        self._tasks.add(task)
        task.add_done_callback(self._turn_done)
        return True

    def _stage_user(self, history: dict[str, Any], incoming: UserInput) -> None:
        seq = (
            self._store.next_sequence(self._session_id)
            if self._store is not None and self._session_id is not None
            else len(history["messages"])
        )
        history["messages"].append(
            {
                "role": "user",
                "seq": seq,
                "text": incoming.display_text or incoming.text,
                "name": "monitor" if isinstance(incoming, BackgroundInput) else None,
                "attachments": _attachment_payloads(
                    incoming.attachments, downloadable=self._store is not None
                ),
            }
        )

    def _turn_done(self, task: asyncio.Task[None]) -> None:
        self._tasks.discard(task)
        if self._turn_task is task:
            self._turn_task = None
            self._turn_terminal = False
            if not self._stopping:
                self._idle.set()

    async def stop_turn(self) -> bool:
        """Stop the active turn, repair its history, and notify the browser."""
        task = self._turn_task
        if task is None or task.done() or self._turn_terminal:
            await self._safe_send({"type": "stop_ignored"})
            return False
        self._stopping = True
        self._idle.clear()
        try:
            agent_turn_started = self.agent.cancel_turn()
            if not agent_turn_started:
                task.cancel()  # the task may not have entered Agent.run yet
            await asyncio.gather(task, return_exceptions=True)
            if not task.cancelled():
                return False
            notices: list[PluginNotice] = getattr(
                self.agent, "drain_plugin_notices", lambda: []
            )()
            event: AgentEvent = (
                self.agent.finalize_cancelled_turn()
                if agent_turn_started
                else TurnCancelled()
            )
            for pending in [
                *getattr(self.agent, "drain_usage", lambda: [])(),
                *notices,
            ]:
                await self._safe_send(_event_to_msg(pending), replay=True)
            await self._safe_send(_event_to_msg(event), replay=True)
            await self._safe_send({"type": "turn_end"}, end_turn=True)
            return True
        finally:
            self._stopping = False
            self._idle.set()

    async def aclose(self) -> None:
        """Stop and await work on server shutdown or explicit session deletion."""
        if self._closed:
            return
        self._closed = True
        if self._background_task is not None:
            self._background_task.cancel()
            await asyncio.gather(self._background_task, return_exceptions=True)
        for pending in self._pending_confirms.values():
            if not pending.future.done():
                pending.future.set_result(False)
        tasks = list(self._tasks)
        agent_turn_started = self.agent.cancel_turn()
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        try:
            notices: list[PluginNotice] = getattr(
                self.agent, "drain_plugin_notices", lambda: []
            )()
            if agent_turn_started and any(task.cancelled() for task in tasks):
                terminal = self.agent.finalize_cancelled_turn()
                for pending in [
                    *getattr(self.agent, "drain_usage", lambda: [])(),
                    *notices,
                    terminal,
                ]:
                    await self._safe_send(_event_to_msg(pending))
        finally:
            close = getattr(self.agent, "aclose", None)
            if close is not None:
                await close()

    async def _run_turn(self, incoming: UserInput) -> None:
        # Serialize turns so one connection's runs share memory safely.
        async with self._run_lock:
            if isinstance(incoming, BackgroundInput):
                await self._safe_send(
                    {
                        "type": "monitor",
                        "text": incoming.text,
                        "history": self.channel.history,
                    }
                )
            self._turn_shell_commands.clear()
            self._turn_process_commands.clear()
            turn = self.agent.run(incoming)
            try:
                # Own the stream so internal failures close it immediately.
                # Viewer transport failures are isolated by LiveChannel.
                async with aclosing(turn):
                    async for event in turn:
                        if isinstance(event, ToolCallStarted):
                            command = event.call.arguments.get("command")
                            if isinstance(command, str):
                                if event.call.name == "run_shell":
                                    self._turn_shell_commands.add(command)
                                elif event.call.name in {
                                    "process_start",
                                    "process_monitor",
                                }:
                                    self._turn_process_commands.add(command)
                        if isinstance(event, (Final, Error)):
                            self._turn_terminal = True
                        frame = _event_to_msg(event)
                        if (
                            isinstance(event, Final)
                            and not frame.get("command")
                            and self._store is not None
                            and self._session_id is not None
                        ):
                            # Use the committed boundary, including hidden tool rows.
                            # A terminal tool result has no assistant row to fork.
                            seq = self._store.next_sequence(self._session_id) - 1
                            tail = self._store.message_records(
                                self._session_id, after_seq=seq - 1, through_seq=seq
                            )
                            if (
                                tail
                                and tail[0].message.role == "assistant"
                                and not tail[0].message.tool_calls
                            ):
                                frame["seq"] = seq
                        await self._safe_send(frame, replay=True)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # never let one turn kill the connection
                self._turn_terminal = True
                await self._safe_send(
                    {"type": "error", "message": f"internal error: {e!r}"},
                    replay=True,
                )
            await self._safe_send({"type": "turn_end"}, end_turn=True)

    async def _edit_turn(self, seq: object, text: str) -> None:
        """Rewind to a stored user message and regenerate from edited text."""
        if getattr(self.agent, "session_command", lambda _: None)(text):
            await self._safe_send(
                {
                    "type": "edit_rejected",
                    "message": "Send session commands as a new message.",
                }
            )
            return
        if self._turn_task is not None and not self._turn_task.done():
            await self._safe_send(
                {
                    "type": "edit_rejected",
                    "message": "wait for or stop the active turn first",
                }
            )
            return
        if self._store is None or self._session_id is None:
            await self._safe_send(
                {"type": "edit_rejected", "message": "editing requires session history"}
            )
            return
        if isinstance(seq, bool) or not isinstance(seq, int) or seq < 0:
            await self._safe_send(
                {"type": "edit_rejected", "message": "invalid message sequence"}
            )
            return
        try:
            record = next(
                (
                    record
                    for record in self._store.message_records(self._session_id)
                    if record.seq == seq
                ),
                None,
            )
            if record is None:
                raise SessionError(f"no message {seq} in session {self._session_id!r}")
            candidate = record.message
            if candidate.role != "user" or candidate.name is not None:
                raise SessionError("only an ordinary user message can be edited")
            if not text.strip() and not candidate.attachments:
                await self._safe_send(
                    {
                        "type": "edit_rejected",
                        "message": "an edited message cannot be empty",
                    }
                )
                return
            original = self._store.rewind_to_user_message(self._session_id, seq)
        except SessionError as exc:
            await self._safe_send({"type": "edit_rejected", "message": str(exc)})
            return

        # Recreate owned clients from the surviving selection. Only an injected
        # client may be transferred across the old agent's aclose().
        previous = self.agent
        self._idle.clear()
        self.agent = self._build_agent(llm=previous.llm if self._llm_factory else None)
        close = getattr(previous, "aclose", None)
        if close is not None:
            await close()
        incoming = UserInput(text=text, attachments=original.attachments)
        if self.spawn_turn(incoming):
            await self._safe_send({"type": "edit_accepted", "seq": seq, "text": text})
        else:  # defensive; reader is serialized
            await self._safe_send(
                {"type": "edit_rejected", "message": "another turn started first"}
            )

    async def _safe_send(
        self, msg: dict[str, Any], *, replay: bool = False, end_turn: bool = False
    ) -> None:
        await self.channel.send(msg, replay=replay, end_turn=end_turn)

    @property
    def busy(self) -> bool:
        return self._selecting or (
            self._turn_task is not None and not self._turn_task.done()
        )

    def history(self) -> dict[str, Any]:
        if self._store is not None and self._session_id is not None:
            return {
                "messages": [
                    _stored_to_display(record.seq, record.message)
                    for record in self._store.message_records(self._session_id)
                ],
                "events": _replay_events(self._store, self._session_id),
            }
        return {
            "messages": [
                _stored_to_display(seq, message)
                for seq, message in enumerate(self.agent.context.messages)
            ],
            "events": [],
            "persistent": False,
        }

    def hello(self, *, home_inbox: bool) -> dict[str, Any]:
        title = ""
        if self._store is not None and self._session_id is not None:
            meta = self._store.get(self._session_id)
            title = meta.title if meta is not None else ""
        return {
            "type": "hello",
            "home_inbox": home_inbox,
            "commands": getattr(self.agent, "commands", CommandCatalog()).metadata(),
            "agent": self.profile.name,
            "model": getattr(
                getattr(self.agent, "current_model", None),
                "model",
                self.profile.llm.model,
            ),
            "picker": picker(self.agent),
            "workspace": str(self.agent.tool_ctx.workspace),
            "session": self._session_id,
            "title": title,
            "limits": {
                "max_attachments": MAX_ATTACHMENTS,
                "image_max_bytes": IMAGE_MAX_BYTES,
                "file_max_bytes": FILE_MAX_BYTES,
                "total_max_bytes": TOTAL_ATTACHMENT_MAX_BYTES,
            },
            "event_cursor": (
                self._store.event_cursor(self._session_id)
                if self._store is not None and self._session_id is not None
                else -1
            ),
        }

    async def serve(
        self, ws: WebSocket, *, inbox_profile: AgentProfile | None = None
    ) -> None:
        """Read this viewer's messages; disconnecting leaves the Agent alive."""
        if self._background_task is None:
            self._background_task = asyncio.create_task(
                pump_background(
                    lambda: self.agent.background, self._idle, self._background_turn
                )
            )

        def greeting() -> dict[str, Any]:
            frame = self.hello(
                home_inbox=getattr(inbox_profile, "home", None) is not None
            )
            if profile_id := getattr(
                getattr(ws, "state", None), "mobile_profile_id", None
            ):
                frame["profile_id"] = profile_id
                # Older hosts could include browser picker metadata but refused
                # switches from a phone. Advertise mobile support explicitly.
                frame["can_select_model"] = frame["picker"] is not None
            return frame

        await self.channel.attach(
            ws,
            greeting,
            self.history,
            lambda: [
                p.message
                for p in self._pending_confirms.values()
                if p.sent and not p.future.done()
            ],
        )
        async with watch_inbox(inbox_profile, self.channel):
            await self._receive(ws)

    async def _receive(self, ws: WebSocket) -> None:
        while not self._closed and self.channel.viewer is ws:
            try:
                msg = await ws.receive_json()
            except ValueError:
                await self._safe_send(
                    {"type": "error", "message": "invalid protocol message"}
                )
                continue
            if self.channel.viewer is not ws or getattr(ws.state, "revoked", False):
                break
            if not isinstance(msg, dict):
                await self._safe_send(
                    {"type": "error", "message": "invalid protocol message"}
                )
                continue
            kind = msg.get("type")
            mobile = getattr(ws.state, "mobile", False)
            if mobile and (
                kind not in ("user", "stop", "confirm_response", "select_model")
                or (
                    kind == "confirm_response"
                    and (
                        not isinstance(msg.get("id"), str)
                        or not msg["id"]
                        or msg.get("scope", "once") != "once"
                    )
                )
            ):
                await self._safe_send(
                    {"type": "error", "message": "Unsupported mobile action"}
                )
                continue
            if kind == "select_model":
                if self.busy or self._stopping:
                    await self._safe_send(
                        await select_model(self.agent, msg, busy=True)
                    )
                    continue
                self._selecting = True
                self._idle.clear()
                try:
                    await self._safe_send(
                        await select_model(self.agent, msg, busy=False, mobile=mobile)
                    )
                finally:
                    self._selecting = False
                    self._idle.set()
            elif kind == "user":
                if not await self.channel.new_input(msg, busy=self.busy):
                    continue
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
                    await self.channel.receipt(msg, accepted=False)
                    await self._safe_send(
                        {"type": "error", "message": f"attachment error: {e}"}
                    )
                    await self._safe_send({"type": "turn_end"})
                    continue
                if incoming is None:
                    if "client_id" in msg:
                        await self.channel.receipt(msg, accepted=False)
                        await self._safe_send({"type": "turn_end"})
                else:
                    # Launch as a tracked task so confirm replies can still be
                    # read concurrently while the server owns the running work.
                    accepted = self.spawn_turn(incoming)
                    await self.channel.receipt(msg, accepted=accepted)
                    if not accepted:
                        await self._safe_send({"type": "turn_busy"})
                    elif (
                        "client_id" not in msg
                        and attachments
                        and getattr(ws.state, "mobile", False)
                    ):
                        await self._safe_send({"type": "upload_accepted"})
            elif kind == "stop":
                await self.stop_turn()
            elif kind == "edit":
                await self._edit_turn(msg.get("seq"), str(msg.get("text", "")))
            elif kind == "confirm_response":
                raw_id = msg.get("id")
                if raw_id is not None and not isinstance(raw_id, str):
                    continue
                # Confirmation is a security boundary: only the literal JSON
                # boolean true approves. Strings/numbers/missing values fail
                # closed instead of inheriting Python truthiness.
                await self._resolve_confirm(
                    raw_id,
                    msg.get("approved") is True,
                    msg.get("scope", "once"),
                )
