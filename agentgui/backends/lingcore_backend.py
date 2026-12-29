# Derived from LingChat; Copyright LingChat contributors; Apache-2.0.
"""LingCore bridge, preserving its native cancellation and history semantics."""

from __future__ import annotations

import asyncio
import copy
from collections.abc import AsyncIterator, Callable
from contextlib import aclosing
from dataclasses import asdict, replace
from pathlib import Path
from typing import Any

from lingcore.agent import Agent
from lingcore.background import BackgroundInbox, BackgroundInput
from lingcore.config import AgentProfile
from lingcore.errors import INCOMPLETE_FINISH_REASONS, incomplete_response_message
from lingcore.events import (
    Compacted,
    DelegatedUsageReported,
    Error,
    Final,
    PluginNotice,
    SkillActivated,
    StreamRetry,
    TextDelta,
    TodoUpdated,
    ToolCallStarted,
    ToolProgress,
    ToolResultEvent,
    TurnCancelled,
    TurnStatsReported,
    UsageReported,
)
from lingcore.message import UserInput
from lingcore.model_readiness import ModelStart
from lingcore.permissions import command_request
from lingcore.plugins.commands import CommandCatalog
from lingcore.sessions import (
    CompactionEventPayload,
    SessionStore,
    StoredMessage,
    new_session_id,
    open_store,
)
from lingcore.todos import todos_from_payload
from lingcore.usage import turn_stats_from_payload

from agentgui.attachments import attachment_payloads
from agentgui.protocol import (
    STATUS_FRAMES,
    ApprovalRequest,
    Frame,
    frame,
    plugin_notice,
    tool_kind,
)
from agentgui.store import SessionRecord, Store
from agentgui.usage import model_usage, timing_frame, usage_frame
from lingchat.editing import close_replaced_agent, rebuild_for_edit

from .base import ApproveFn, BackendBase, Capabilities, UserTurn


class ProfileCache:
    def __init__(self) -> None:
        self.profiles: dict[str, AgentProfile] = {}
        self.loaded: dict[str, tuple[AgentProfile, SessionStore | None]] = {}

    def profile(self, path: str) -> AgentProfile:
        key = str(Path(path).expanduser().resolve())
        if key not in self.profiles:
            self.profiles[key] = AgentProfile.load(key)
        return self.profiles[key]

    def get(self, path: str) -> tuple[AgentProfile, SessionStore | None]:
        key = str(Path(path).expanduser().resolve())
        if key not in self.loaded:
            profile = self.profile(key)
            store, notice = open_store(profile)
            if notice:
                raise ValueError(notice)
            self.loaded[key] = profile, store
        return self.loaded[key]

    def read_history(
        self, session: SessionRecord, cached: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        """Resolve current native messages on demand, including after restart."""
        sid = session.native_id
        if not sid:
            return []
        _, store = self.get(session.options["profile"])
        if not store:
            return []
        return _render_history(
            store.message_records(sid), store.events(sid), _status(cached)
        )[0]

    def close(self) -> None:
        for _, store in self.loaded.values():
            if store:
                store.close()


def event_frame(event: Any) -> Frame:
    match event:
        case TextDelta(text):
            return frame("text", delta=text)
        case ToolProgress(call_id, payload):
            from lingcore.delegation.presentation import progress_text

            return frame(
                "notice", level="info", text=progress_text(payload), progress_id=call_id
            )
        case DelegatedUsageReported(records):
            return frame(
                "notice",
                level="info",
                text=f"Workers: {sum(r.usage.input_tokens + r.usage.output_tokens for r in records)} tokens",
                delegated=True,
            )
        case ToolCallStarted(call):
            return frame(
                "tool_call",
                id=call.id,
                name=call.name,
                kind=tool_kind(call.name),
                arguments=call.arguments,
            )
        case ToolResultEvent(result):
            return frame(
                "tool_result",
                id=result.call_id,
                name=result.name,
                ok=result.ok,
                content=result.content,
                attachments=attachment_payloads(result.attachments),
            )
        case Final(content):
            if command := getattr(event, "command", None):
                status = getattr(event, "status", None)
                return frame(
                    "final",
                    content=content,
                    command=command,
                    **({"status": asdict(status)} if status else {}),
                )
            return frame("final", content=content)
        case Error(message, finish_reason, partial_content):
            return frame(
                "error",
                message=message,
                **({"finish_reason": finish_reason} if finish_reason else {}),
                **(
                    {"partial_content": partial_content}
                    if partial_content is not None
                    else {}
                ),
            )
        case TurnCancelled(reason, steered=steered):
            return frame(
                "cancelled", reason=reason, **({"steered": True} if steered else {})
            )
        case TodoUpdated(todos):
            return frame("todos", todos=[item.model_dump() for item in todos])
        case PluginNotice(plugin, hook, action, message):
            return plugin_notice(plugin, hook, action, message)
        case SkillActivated(name, active):
            return frame(
                "notice",
                level="info",
                text=f"Skill {'activated' if active else 'deactivated'}: {name}",
            )
        case Compacted(count, before, after):
            return frame(
                "notice",
                level="info",
                text=f"Context compacted: {count} messages ({before} → {after} tokens).",
            )
        case UsageReported(usage, purpose):
            # One model request (reply, summarizer, or vision fallback);
            # LingCore reports only what the provider returned.
            return usage_frame(
                [
                    model_usage(
                        usage.model,
                        input=usage.input_tokens,
                        output=usage.output_tokens,
                        cached=usage.cached_input_tokens,
                        reasoning=usage.reasoning_tokens,
                    )
                ],
                scope="request",
                cumulative=False,
                cache_in_input=True,
                input=usage.input_tokens,
                output=usage.output_tokens,
                cached=usage.cached_input_tokens,
                purpose=purpose,
            )
        case TurnStatsReported(stats):
            # LingCore's own measurement; it supersedes the connection's clock.
            return timing_frame(
                started_at=stats.started_at,
                ended_at=stats.ended_at,
                elapsed_ms=stats.elapsed_ms,
                model_ms=stats.model_ms,
            )
        case StreamRetry(attempt, maximum, reason, discarded):
            return frame(
                "notice",
                level="warning",
                text=f"{reason}; retrying ({attempt}/{maximum})",
                discarded_chars=discarded,
            )
    return frame("notice", level="info", text=str(event))


class LingCoreBackend(BackendBase):
    capabilities = Capabilities(
        edit_regenerate=True,
        fork=True,
        images=True,
        files=True,
        thinking=True,
        fork_at_message=True,
    )

    def __init__(
        self,
        store: Store,
        cache: ProfileCache,
        llm_factory: Callable[[], Any] | None = None,
    ) -> None:
        super().__init__(store)
        self.cache, self.llm_factory = cache, llm_factory
        store.native_reader = cache.read_history
        self.task: asyncio.Task[Any] | None = None
        self.agent: Agent | None = None
        self.start_model: ModelStart | None = None
        self.native: SessionStore | None = None
        self._edited_from: int | None = None
        self.profile: AgentProfile
        self.options: dict[str, Any]

    async def start(self, session: SessionRecord, approve: ApproveFn) -> None:
        await super().start(session, approve)
        profile, self.native = self.cache.get(session.options["profile"])
        if self.native is None:
            self.store.keep_in_memory(session)
        self.profile = profile.model_copy(deep=True)
        self.profile.workspace = session.workspace
        if session.autonomy == "ask":
            # Direct filesystem writers lack a per-write approval hook.
            safe = {
                "read_file",
                "list_dir",
                "search",
                "search_web",
                "fetch_url",
                "calendar_list",
                "run_shell",
                # Only rewrites the agent's own in-memory checklist.
                "todo_write",
            }
            safe.update(
                self.profile.initial_tool_set()
                & {
                    "activate_skill",
                    "task_list",
                    "daily_recall",
                    "memory",
                    "task_update",
                    "schedule",
                    "spawn_agent",
                    "wait_agent",
                    "interrupt_agent",
                }
            )
            self.profile = self.profile.with_tool_ceiling(safe)
            # Ask narrows the profile. It must never unlock a gated tool.
        self.options = copy.deepcopy(self.profile.tool_options)
        if getattr(profile, "home", None) is not None:
            self.options["_home_workspace"] = str(profile.workspace_path())
        if session.autonomy == "ask":
            for name in ("memory", "task_update"):
                if name in self.profile.tools:
                    self.options.setdefault(name, {})["confirm_writes"] = True
        if "run_shell" in self.profile.tools:
            self.options.setdefault("run_shell", {})["require_confirmation"] = True
            if session.autonomy == "ask":
                self.options["run_shell"]["allow_patterns"] = []
        # Edit and fork are native session-store operations.
        self.capabilities = replace(
            self.capabilities,
            edit_regenerate=self.native is not None,
            fork=self.native is not None,
            fork_at_message=self.native is not None,
        )
        if not session.native_id:
            self.save_native(new_session_id())
            if self.native:
                self.store.own_native(session, self.native.db_path)
        start, self.start_model = self.start_model, None
        self.agent = self._build(start_model=start)
        self.sync_history()

    def _build(
        self, llm: Any = None, *, start_model: ModelStart | None = None
    ) -> Agent:
        agent = Agent.from_profile(
            self.profile,
            confirm=self.confirm,
            base_dir=Path(self.session.workspace),
            # Do not overwrite the live agent's skill or todo state on a failed edit.
            tool_options=dict(self.options),
            llm=llm or (self.llm_factory() if self.llm_factory else None),
            session_store=self.native,
            session_id=self.session.native_id,
            model_start=start_model or ModelStart(),
        )
        agent.background.enabled = True
        agent.tool_ctx.allow_command_grants = self.session.autonomy == "edit"
        agent.tool_ctx.supports_async_confirm = True
        if agent.tool_ctx.delegation is not None:
            agent.tool_ctx.delegation.broker.async_confirm = True
        return agent

    @property
    def background(self) -> BackgroundInbox | None:
        return self.agent.background if self.agent else None

    async def confirm(self, prompt: str) -> bool:
        request = command_request.get()
        if request and (
            not self.agent
            or request.context is not self.agent.tool_ctx
            or request.command != prompt
        ):
            request = None
        shell = bool(request and request.tool == "run_shell")
        process = bool(request and request.tool in {"process_start", "process_monitor"})
        repeatable = bool(request and getattr(request, "session_key", None) is not None)
        if process:
            kind, title = "shell", "Start background process?"
        elif shell:
            kind, title = "shell", "Run shell command?"
        else:
            kind, title = "other", "Approve tool action?"
        answer = await self.approve(
            ApprovalRequest(
                kind,
                title,
                prompt,
                boundary=f"{request.runner} · network {'on' if request.network else 'off'}"
                if request
                else None,
                scope="exact_command" if repeatable else None,
                options=["once", "session", "deny"] if repeatable else ["once", "deny"],
            )
        )
        if answer == "session" and repeatable and request:
            return (
                request.remember()
                or request.session_key in request.context.command_grants
            )
        return answer == "once"

    @property
    def grants(self) -> dict[tuple[str, str, bool, str], None]:
        return getattr(self.agent.tool_ctx, "command_grants", {}) if self.agent else {}

    def commands_metadata(self) -> list[dict[str, str]]:
        return getattr(self.agent, "commands", CommandCatalog()).metadata()

    def session_command(self, text: str) -> str | None:
        command = getattr(self.agent, "session_command", lambda _: None)(text)
        return command if isinstance(command, str) else None

    async def run_turn(self, inp: UserTurn) -> AsyncIterator[Frame]:
        assert self.agent
        catalog = getattr(self.agent, "commands", CommandCatalog())
        incoming = catalog.resolve(inp.text, reserved=()) or UserInput(text=inp.text)
        input_type = BackgroundInput if inp.background else UserInput
        incoming = input_type(
            text=incoming.text,
            display_text=incoming.display_text,
            attachments=inp.attachments,
            read_only=incoming.read_only,
            command_tools=incoming.command_tools,
        )
        self.task = asyncio.current_task()
        try:
            async with aclosing(self.agent.run(incoming)) as stream:
                async for event in stream:
                    yield event_frame(event)
        finally:
            self.task = None
            self.sync_history()

    async def stop(self) -> list[Frame]:
        assert self.agent
        task = self.task
        started = self.agent.cancel_turn()
        if task and task is not asyncio.current_task():
            if not started:
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)
        notices: list[PluginNotice] = getattr(
            self.agent, "drain_plugin_notices", lambda: []
        )()
        result = self.agent.finalize_cancelled_turn() if started else TurnCancelled()
        self.sync_history()
        # Requests that finished before the cancellation landed were billed.
        return (
            [event_frame(u) for u in self.agent.drain_usage()]
            + [event_frame(notice) for notice in notices]
            + [event_frame(result)]
        )

    def reconcile(self, status: list[dict[str, Any]]) -> None:
        # Reconcile after native cancellation finalization, then retain status
        # information that LingCore's canonical messages do not carry. Frames
        # whose turn survived the rebuild already kept their place; only those
        # whose turn has no native row (blocked input, a rolled-back tail) are
        # appended to the last turn.
        kept = self.sync_history()
        missing = []
        for wire in status:
            if wire in kept:
                kept.remove(wire)
            else:
                missing.append(wire)
        self.store.append_status(self.session.id, missing)

    def sync_history(self) -> list[dict[str, Any]]:
        """Cache only display status and sequence numbers for persisted chats."""
        sid = self.session.native_id
        if not sid or not self.agent:
            return []
        cached = self.store.cached_turns(self.session.id)
        status = _status(cached, self._edited_from)
        if self.native:
            records = self.native.message_records(sid)
            rows: list[dict[str, Any]] = [
                {"seq": r.seq, "role": r.message.role, "frames": status.get(r.seq, [])}
                for r in records
            ]
            kept = [frame for row in rows for frame in row["frames"]]
            for record in records:
                m = record.message
                if m.finish_reason in INCOMPLETE_FINISH_REASONS:
                    kept.append(_incomplete(record))
        else:
            records = [
                StoredMessage(i, m) for i, m in enumerate(self.agent.context.messages)
            ]
            rows, kept = _render_history(records, [], status)
        if cached != rows:
            self.store.replace_turns(self.session.id, rows)
            if self.session.title == "New chat":
                first = next(
                    (
                        r.message
                        for r in records
                        if r.message.role == "user" and not r.message.name
                    ),
                    None,
                )
                if first:
                    text = (
                        first.input_text
                        if first.input_text is not None
                        else first.content
                    )
                    self.session.title = (" ".join(text.split()) or "Attachments")[:80]
            self.store.save(self.session)
        self._edited_from = None
        return kept

    async def edit(self, seq: int, text: str) -> AsyncIterator[Frame]:
        if not self.native or not self.agent or not self.session.native_id:
            raise ValueError("editing requires native session history")
        previous = self.agent
        self.agent, original = await rebuild_for_edit(
            previous,
            seq,
            text,
            lambda: self._build(previous.llm if self.llm_factory else None),
        )
        # The native edit has committed. Replace the display cache in one
        # pass at turn end, excluding status frames from the discarded tail.
        self._edited_from = seq
        await close_replaced_agent(previous)
        yield frame("edit_accepted", seq=seq, text=text)
        async for event in self.run_turn(UserTurn(text, original.attachments)):
            yield event

    def fork_stored(
        self, session: SessionRecord, through_seq: int | None
    ) -> SessionRecord:
        _, native = self.cache.get(session.options["profile"])
        if not native or not session.native_id:
            raise ValueError("forking requires native session history")
        child = native.fork_session(session.native_id, through_seq=through_seq)
        try:
            rec = self.store.clone(session, child.id, through_seq)
            self.store.own_native(rec, native.db_path)
            return rec
        except Exception:
            native.delete(child.id)
            raise

    async def fork(self, through_seq: int | None) -> SessionRecord:
        return self.fork_stored(self.session, through_seq)

    async def close(self) -> None:
        if self.task:
            await self.stop()
        close = getattr(self.agent, "aclose", None)
        if close is not None:
            await close()


def _status(
    rows: list[dict[str, Any]], before: int | None = None
) -> dict[int, list[dict[str, Any]]]:
    return {
        t["seq"]: [
            f
            for f in t["frames"]
            if f["type"] in STATUS_FRAMES and "partial_content" not in f
        ]
        for t in rows
        if before is None or t["seq"] < before
    }


def _incomplete(record: StoredMessage) -> dict[str, Any]:
    m = record.message
    assert m.finish_reason is not None
    return event_frame(
        Error(
            m.finish_detail or incomplete_response_message(m.finish_reason),
            finish_reason=m.finish_reason,
            partial_content=m.content,
        )
    ).to_wire()


def _render_history(
    records: list[StoredMessage],
    events: list[Any],
    old_status: dict[int, list[dict[str, Any]]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    turns = []
    kept: list[dict[str, Any]] = []
    for record in records:
        m = record.message
        frames: list[dict[str, Any]] = []
        if m.role == "user":
            frames.append(
                {
                    "type": "user",
                    "text": m.input_text if m.input_text is not None else m.content,
                    "name": m.name,
                    "attachments": [
                        a.model_dump(exclude={"fallback_text"}) for a in m.attachments
                    ],
                }
            )
        elif m.role == "assistant":
            if m.content:
                frames.append({"type": "text", "delta": m.content})
            frames.extend(
                {
                    "type": "tool_call",
                    "id": tc.id,
                    "name": tc.name,
                    "kind": tool_kind(tc.name),
                    "arguments": tc.arguments,
                }
                for tc in m.tool_calls
            )
            if m.finish_reason in INCOMPLETE_FINISH_REASONS:
                incomplete = _incomplete(record)
                frames.append(incomplete)
                kept.append(incomplete)
        else:
            frames.append(
                {
                    "type": "tool_result",
                    "id": m.tool_call_id,
                    "name": m.name,
                    "ok": not m.content.startswith("ERROR: "),
                    "content": m.content,
                }
            )
        for event in events:
            if event.message_seq != record.seq:
                continue
            if event.kind == "compaction":
                frames.extend(
                    event_frame(UsageReported(u, u.purpose)).to_wire()
                    for u in getattr(event, "manual_usage", ())
                )
                # Replay the same short notice, never the stored summary.
                try:
                    summary = CompactionEventPayload.model_validate(event.payload)
                except ValueError:
                    continue
                compact = Compacted(
                    summary.summarized_messages,
                    summary.before_tokens,
                    summary.after_tokens,
                )
                frames.append(event_frame(compact).to_wire())
                continue
            if event.kind == "todo_state":
                todos = todos_from_payload(event.payload)
                if todos is not None:
                    frames.append(
                        {
                            "type": "todos",
                            "todos": [item.model_dump() for item in todos],
                        }
                    )
                continue
            if event.kind == "turn_stats":
                # Anchored to the turn's user row: the same usage frames
                # the turn streamed, then its timing.
                stats = turn_stats_from_payload(event.payload)
                if stats is not None:
                    frames.extend(
                        event_frame(UsageReported(usage, usage.purpose)).to_wire()
                        for usage in stats.usage
                    )
                    if stats.delegated:
                        frames.append(
                            event_frame(
                                DelegatedUsageReported(stats.delegated)
                            ).to_wire()
                        )
                    frames.append(event_frame(TurnStatsReported(stats)).to_wire())
                continue
            frames.append(
                {
                    "type": "notice",
                    "level": "info",
                    "text": f"Session event · {event.kind}",
                }
            )
        status = [f for f in old_status.get(record.seq, []) if f not in frames]
        frames.extend(status)
        kept.extend(status)
        turns.append({"seq": record.seq, "role": m.role, "frames": frames})
    return turns, kept
