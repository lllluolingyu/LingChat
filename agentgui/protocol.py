"""Backend-neutral wire frames. Only explicit approval decisions grant access."""

from __future__ import annotations

import secrets
from dataclasses import asdict, dataclass, field
from typing import Any, Literal

Decision = Literal["once", "session", "deny"]

# Transcript frames no native history carries. A backend that rebuilds GUI turns
# from its own history must keep these, or replay loses them. (LingCore keeps
# usage and timing itself, as turn_stats events, so they are rebuilt instead.)
STATUS_FRAMES = frozenset({"error", "cancelled", "notice", "plugin_notice"})


@dataclass(slots=True)
class Frame:
    type: str
    data: dict[str, Any] = field(default_factory=dict)

    def to_wire(self) -> dict[str, Any]:
        return {**self.data, "type": self.type}


def frame(type_: str, **data: Any) -> Frame:
    return Frame(type_, data)


def decision(value: object) -> Decision:
    if value == "once":
        return "once"
    if value == "session":
        return "session"
    return "deny"


@dataclass(slots=True)
class ApprovalRequest:
    kind: str
    title: str
    detail: str
    diff: str | None = None
    options: list[str] = field(default_factory=lambda: ["once", "deny"])
    id: str = field(default_factory=lambda: secrets.token_urlsafe(32))
    boundary: str | None = None
    scope: Literal["exact_command", "exact_action", "native"] | None = None

    def to_wire(self) -> dict[str, Any]:
        return {"type": "approval", **asdict(self)}


def tool_kind(name: str) -> str:
    key = name.lower()
    if key.startswith("mcp__") or key == "mcptoolcall":
        return "mcp"
    if key in {
        "bash",
        "monitor",
        "run_shell",
        "process_start",
        "process_monitor",
        "commandexecution",
        "shell",
    }:
        return "shell"
    if key in {
        "edit",
        "write",
        "multiedit",
        "filechange",
        "write_file",
        "edit_file",
        "apply_patch",
        "patch_file",
    }:
        return "edit"
    if key in {"read", "read_file", "list_dir"}:
        return "read"
    if key in {"glob", "grep", "search", "search_files"}:
        return "search"
    if key in {
        "webfetch",
        "websearch",
        "websearchcall",
        "web_search",
        "search_web",
        "fetch_url",
    }:
        return "web"
    return "other"


def plugin_notice(plugin: str, hook: str, action: str, message: str) -> Frame:
    """Visible plugin policy event shared with LingCore frontends."""
    return frame(
        "plugin_notice", plugin=plugin, hook=hook, action=action, message=message
    )
