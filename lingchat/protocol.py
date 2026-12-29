"""Project LingCore messages and runtime events onto the browser protocol."""

from __future__ import annotations

from dataclasses import asdict
from typing import Any
from urllib.parse import quote

from lingcore.errors import (
    INCOMPLETE_FINISH_REASONS,
    ToolError,
    incomplete_response_message,
)
from lingcore.events import (
    AgentEvent,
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
from lingcore.media import attachment_from_wire
from lingcore.media_types import MAX_ATTACHMENTS, decoded_payload_size, sanitize_name
from lingcore.message import Attachment, Message
from lingcore.sessions import SessionEvent, SessionStore
from lingcore.todos import todos_from_payload
from lingcore.usage import TokenUsage, turn_stats_from_payload


def _attachment_payloads(
    attachments: list[Attachment], *, downloadable: bool = False
) -> list[dict[str, Any]]:
    """Return safe browser metadata for attachments.

    ``fallback_text`` is always model-only. Images retain their validated base64
    bytes for inline previews; every other kind omits ``data`` and is fetched as
    an authenticated download only after it has a stored message sequence.
    """
    payloads: list[dict[str, Any]] = []
    for attachment in attachments:
        excluded = {"fallback_text"}
        if attachment.kind != "image":
            excluded.add("data")
        payload = attachment.model_dump(exclude=excluded)
        payload["size"] = decoded_payload_size(attachment.data)
        payload["download"] = downloadable
        payloads.append(payload)
    return payloads


def _validate_attachments(raw: object) -> list[Attachment]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValueError("attachments must be a list")
    if len(raw) > MAX_ATTACHMENTS:
        raise ValueError(f"too many attachments ({len(raw)}; limit {MAX_ATTACHMENTS})")
    out: list[Attachment] = []
    for item in raw:
        try:
            out.append(attachment_from_wire(item))
        except ToolError as e:
            raise ValueError(str(e)) from None
        except Exception:
            raise ValueError("Could not read this attachment.") from None
    return out


def _usage_msg(usage: TokenUsage, *, purpose: str | None = None) -> dict[str, Any]:
    """One model request's provider-reported tokens (reply, summarizer, or
    vision fallback). Advisory: this UI has no cost accounting. ``scope`` and
    ``cache_in_input`` match AgentGUI's frame, so both UIs share one ledger
    (lingchat/shared/usage.js)."""
    return {
        "type": "usage",
        "model": usage.model,
        "input": usage.input_tokens,
        "output": usage.output_tokens,
        "cached": usage.cached_input_tokens,
        "reasoning": usage.reasoning_tokens,
        "scope": "request",
        "cache_in_input": True,
        "purpose": purpose or usage.purpose,
    }


def _timing_msg(stats: Any) -> dict[str, Any]:
    """When a turn ran and how long LingCore measured it generating."""
    return {
        "type": "timing",
        "started_at": stats.started_at.isoformat(),
        "ended_at": stats.ended_at.isoformat(),
        "elapsed_ms": stats.elapsed_ms,
        "model_ms": stats.model_ms,
    }


def _event_to_msg(event: AgentEvent) -> dict[str, Any]:
    """Map an AgentEvent to a JSON-serializable message for the browser."""
    match event:
        case TextDelta(text):
            return {"type": "text", "text": text}
        case ToolProgress(call_id, payload):
            return {"type": "tool_progress", "id": call_id, "payload": payload}
        case DelegatedUsageReported(records):
            return {"type": "delegated_usage", "records": [asdict(r) for r in records]}
        case ToolCallStarted(call):
            # call.id / call_id let the browser pair a result with its exact
            # card — pairing by name misroutes parallel calls to the same tool.
            return {
                "type": "tool_call",
                "id": call.id,
                "name": call.name,
                "arguments": call.arguments,
            }
        case ToolResultEvent(result):
            return {
                "type": "tool_result",
                "id": result.call_id,
                "name": result.name,
                "ok": result.ok,
                "content": result.content,
                "attachments": _attachment_payloads(result.attachments),
            }
        case PluginNotice(plugin, hook, action, message):
            return {
                "type": "plugin_notice",
                "plugin": plugin,
                "hook": hook,
                "action": action,
                "message": message,
            }
        case SkillActivated(name, active):
            return {"type": "skill", "name": name, "active": active}
        case Compacted(summarized_messages, before_tokens, after_tokens):
            return {
                "type": "compact",
                "summarized_messages": summarized_messages,
                "before_tokens": before_tokens,
                "after_tokens": after_tokens,
            }
        case StreamRetry(attempt, max_attempts, reason, discarded_chars):
            return {
                "type": "stream_retry",
                "attempt": attempt,
                "max_attempts": max_attempts,
                "reason": reason,
                "discarded_chars": discarded_chars,
            }
        case UsageReported(usage, purpose):
            return _usage_msg(usage, purpose=purpose)
        case TurnStatsReported(stats):
            return _timing_msg(stats)
        case TodoUpdated(todos):
            return {"type": "todos", "todos": [item.model_dump() for item in todos]}
        case TurnCancelled(reason, steered=steered):
            return {
                "type": "cancelled",
                "reason": reason,
                **({"steered": True} if steered else {}),
            }
        case Final(content):
            if command := getattr(event, "command", None):
                payload = {"type": "final", "text": content, "command": command}
                if status := getattr(event, "status", None):
                    payload["status"] = asdict(status)
                return payload
            return {"type": "final", "text": content}
        case Error(message, finish_reason, partial_content):
            return {
                "type": "error",
                "message": message,
                **({"finish_reason": finish_reason} if finish_reason else {}),
                **(
                    {"partial_content": partial_content}
                    if partial_content is not None
                    else {}
                ),
            }
    return {"type": "unknown"}  # pragma: no cover - exhaustive match above


def _stored_to_display(seq: int, m: Message) -> dict[str, Any]:
    """Map one stored message to the shape the transcript endpoint serves.

    ``ToolResult.ok`` is not stored on ``Message``; the loop encodes failures
    as an ``"ERROR: "`` content prefix (its own convention), which is what
    ``ok`` reflects here.
    """
    if m.role == "user":
        return {
            "seq": seq,
            "role": "user",
            "text": m.input_text if m.input_text is not None else m.content,
            "name": m.name,
            "attachments": _attachment_payloads(m.attachments, downloadable=True),
        }
    if m.role == "assistant":
        return {
            "seq": seq,
            "role": "assistant",
            "text": m.content,
            **(
                {
                    "finish_reason": m.finish_reason,
                    "error": m.finish_detail
                    or incomplete_response_message(m.finish_reason),
                }
                if m.finish_reason in INCOMPLETE_FINISH_REASONS
                else {}
            ),
            "tool_calls": [
                {"id": tc.id, "name": tc.name, "arguments": tc.arguments}
                for tc in m.tool_calls
            ],
        }
    return {
        "seq": seq,
        "role": "tool",
        "id": m.tool_call_id,
        "name": m.name,
        "ok": not m.content.startswith("ERROR: "),
        "content": m.content,
    }


def _stored_event_to_display(event: SessionEvent) -> dict[str, Any] | None:
    """Map a durable LingCore runtime event to the replay wire contract.

    Events are derived state, so a malformed payload is omitted rather than
    making the canonical transcript endpoint fail. ``event_seq`` remains a
    monotonic cursor even when an omitted or rewound event leaves a gap.
    """
    base = {
        "event_seq": event.event_seq,
        "message_seq": event.message_seq,
        "created_at": event.created_at.isoformat(),
    }
    if event.kind == "compaction":
        keys = (
            "summarized_messages",
            "before_tokens",
            "after_tokens",
        )
        values = [event.payload.get(key) for key in keys]
        if not all(
            isinstance(value, int) and not isinstance(value, bool) and value >= 0
            for value in values
        ):
            return None
        usage = [_usage_msg(u) for u in getattr(event, "manual_usage", ())]
        return {
            **base,
            "type": "compact",
            **({"usage": usage} if usage else {}),
            **dict(zip(keys, values, strict=True)),
        }
    if event.kind == "skill_state":
        state: dict[str, list[str]] = {}
        for key in ("active", "activated", "deactivated"):
            value = event.payload.get(key)
            if not isinstance(value, list) or not all(
                isinstance(name, str) and name for name in value
            ):
                return None
            state[key] = list(dict.fromkeys(value))
        return {**base, "type": "skill_state", **state}
    if event.kind == "todo_state":
        todos = todos_from_payload(event.payload)
        if todos is None:
            return None
        return {
            **base,
            "type": "todos",
            "todos": [item.model_dump() for item in todos],
        }
    if event.kind == "turn_stats":
        # Anchored to the turn's user message: the usage messages the turn
        # streamed, and its timing.
        stats = turn_stats_from_payload(event.payload)
        if stats is None:
            return None
        return {
            **base,
            "type": "turn_stats",
            "usage": [_usage_msg(usage) for usage in stats.usage],
            "delegated": _event_to_msg(DelegatedUsageReported(stats.delegated)),
            "timing": _timing_msg(stats),
        }
    return None


def _replay_events(
    store: SessionStore, session_id: str, *, after: int = -1
) -> list[dict[str, Any]]:
    display: list[dict[str, Any]] = []
    for event in store.events(session_id, after_seq=after):
        mapped = _stored_event_to_display(event)
        if mapped is not None:
            display.append(mapped)
    return display


def _content_disposition(name: str | None) -> str:
    safe = sanitize_name(name, fallback="attachment")
    fallback = safe.encode("ascii", errors="replace").decode("ascii")
    fallback = fallback.replace("\\", "\\\\").replace('"', '\\"')
    encoded = quote(safe, safe="")
    return f"attachment; filename=\"{fallback}\"; filename*=UTF-8''{encoded}"
