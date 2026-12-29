"""Google Antigravity CLI over its ACP v1 stdio transport."""

from __future__ import annotations

import asyncio
import difflib
import json
from collections.abc import AsyncIterator, Iterator
from typing import Any

from agentgui.protocol import ApprovalRequest, Frame, frame
from agentgui.store import Autonomy, SessionRecord, Store
from agentgui.usage import model_usage, usage_frame

from ._jsonrpc import JsonRpc
from ._procs import resolve_executable
from .base import ApproveFn, BackendBase, Capabilities, UserTurn

_MODES: dict[Autonomy, str] = {"ask": "default", "edit": "accept-edits"}
_KINDS = {
    "execute": "shell",
    "edit": "edit",
    "delete": "edit",
    "move": "edit",
    "read": "read",
    "search": "search",
    "fetch": "web",
}


def _display(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


def _diff(call: dict[str, Any]) -> str | None:
    lines: list[str] = []
    for block in call.get("content") or []:
        if block["type"] == "diff":
            path = block["path"]
            lines.extend(
                difflib.unified_diff(
                    (block.get("oldText") or "").splitlines(),
                    block["newText"].splitlines(),
                    fromfile=f"a/{path}",
                    tofile=f"b/{path}",
                    lineterm="",
                )
            )
    return "\n".join(lines) or None


class AgyBackend(BackendBase):
    def __init__(self, store: Store) -> None:
        super().__init__(store)
        self.rpc: JsonRpc | None = None
        self.task: asyncio.Task[Any] | None = None
        self.updates: asyncio.Queue[dict[str, Any] | None] | None = None
        self.stopping = False
        self.calls: dict[str, dict[str, Any]] = {}
        self.model = ""
        self.context_pct: float | None = None

    async def start(self, session: SessionRecord, approve: ApproveFn) -> None:
        await super().start(session, approve)
        await self._connect()

    async def _connect(self) -> None:
        workspace = self.session.workspace
        command = [
            resolve_executable("agy", workspace),
            "acp",
            "--sandbox",
        ]
        self.rpc = rpc = JsonRpc(
            self._request, jsonrpc2=True, on_notification=self._notify
        )
        try:
            await rpc.start(command, workspace)
            info = await rpc.request(
                "initialize",
                {
                    "protocolVersion": 1,
                    "clientCapabilities": {},
                    "clientInfo": {"name": "agentgui", "version": "0.8.4"},
                },
            )
            if info["protocolVersion"] != 1:
                raise ValueError("Antigravity must support ACP protocol version 1")
            caps = info.get("agentCapabilities", {})
            self.capabilities = Capabilities(
                thinking=True,
                images=bool(caps.get("promptCapabilities", {}).get("image")),
            )
            params = {"cwd": workspace, "mcpServers": []}
            sid = self.session.native_id
            if sid:
                # The GUI already owns display history. Resume emits no replay.
                await rpc.request("session/resume", {**params, "sessionId": sid})
            else:
                result = await rpc.request("session/new", params)
                sid = result["sessionId"]
                self.save_native(sid)
            settings = {}
            if self.session.native_model:
                settings["model"] = self.session.native_model
            settings["mode"] = _MODES[self.session.autonomy]
            for key, value in settings.items():
                configured = await rpc.request(
                    "session/set_config_option",
                    {
                        "sessionId": sid,
                        "configId": key,
                        "value": value,
                    },
                )
                active = {
                    o["id"]: o["currentValue"] for o in configured["configOptions"]
                }
                if active.get(key) != value:
                    raise ValueError(f"Antigravity did not select {key} {value!r}")
                self.model = active.get("model", self.session.native_model)
        except BaseException:
            await rpc.close()
            raise

    async def _request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method != "session/request_permission":
            raise ValueError(f"Unsupported ACP client request: {method}")
        cancelled = {"outcome": {"outcome": "cancelled"}}
        if (
            not self.task
            or self.stopping
            or params.get("sessionId") != self.session.native_id
        ):
            return cancelled
        partial = params["toolCall"]
        call = {**self.calls.get(partial["toolCallId"], {}), **partial}
        options = {option["kind"]: option["optionId"] for option in params["options"]}
        # ACP's allow_always may persist beyond this GUI session.
        choice = "reject_once"
        if "allow_once" in options:
            answer = await self.approve(
                ApprovalRequest(
                    _KINDS.get(call.get("kind", ""), "other"),
                    call.get("title") or "Allow Antigravity tool?",
                    _display(
                        call.get("rawInput")
                        or call.get("locations")
                        or call.get("title")
                        or call["toolCallId"]
                    ),
                    diff=_diff(call),
                    options=["once", "deny"],
                )
            )
            if answer == "once":
                choice = "allow_once"
        if self.stopping or choice not in options:
            return cancelled
        return {"outcome": {"outcome": "selected", "optionId": options[choice]}}

    def _notify(self, msg: dict[str, Any]) -> None:
        if self.updates is None or msg["method"] != "session/update":
            return
        params = msg["params"]
        if params["sessionId"] == self.session.native_id:
            self.updates.put_nowait(params["update"])

    def _update(self, update: dict[str, Any]) -> Iterator[Frame]:
        kind = update["sessionUpdate"]
        if kind == "usage_update" and update.get("size"):
            self.context_pct = 100 * update["used"] / update["size"]
        elif kind in {"agent_message_chunk", "agent_thought_chunk"}:
            content = update["content"]
            if content["type"] == "text":
                yield frame(
                    "text" if kind == "agent_message_chunk" else "thinking",
                    delta=content["text"],
                )
        elif kind in {"tool_call", "tool_call_update"}:
            ident = update["toolCallId"]
            first = ident not in self.calls
            call = self.calls.setdefault(ident, {})
            call.update(update)
            name = call.get("title") or call.get("kind") or "Tool"
            if first:
                yield frame(
                    "tool_call",
                    id=ident,
                    name=name,
                    kind=_KINDS.get(call.get("kind", ""), "other"),
                    arguments=call.get("rawInput") or {},
                )
            if update.get("status") in {"completed", "failed"}:
                text = "\n".join(
                    block["content"]["text"]
                    for block in call.get("content") or []
                    if block["type"] == "content" and block["content"]["type"] == "text"
                )
                yield frame(
                    "tool_result",
                    id=ident,
                    name=name,
                    ok=update["status"] == "completed",
                    content=text or _display(call.get("rawOutput", update["status"])),
                    diff=_diff(call),
                    attachments=[],
                )

    async def run_turn(self, inp: UserTurn) -> AsyncIterator[Frame]:
        prompt: list[dict[str, str]] = []
        if inp.text:
            prompt.append({"type": "text", "text": inp.text})
        for attachment in inp.attachments:
            if attachment.kind != "image" or not self.capabilities.images:
                raise ValueError(
                    "This Antigravity session only accepts supported images"
                )
            prompt.append(
                {
                    "type": "image",
                    "mimeType": attachment.media_type,
                    "data": attachment.data,
                }
            )
        if self.rpc and self.rpc.closed:
            await self.rpc.close()
            await self._connect()
        assert self.rpc
        self.task = asyncio.current_task()
        self.stopping = False
        self.calls.clear()
        updates: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self.updates = updates
        params = {"sessionId": self.session.native_id, "prompt": prompt}
        # The prompt reply follows all streamed updates. An approval may keep
        # the request outstanding until the user returns to the GUI.
        pending = asyncio.create_task(
            self.rpc.request("session/prompt", params, timeout=None)
        )
        pending.add_done_callback(lambda _: updates.put_nowait(None))
        try:
            while (update := await updates.get()) is not None:
                for value in self._update(update):
                    yield value
            result = await pending
            if usage := result.get("usage"):
                # agy reports per-prompt totals. Cached reads/writes are
                # separate from input, while thought tokens are part of output.
                counts = dict(
                    input=usage["inputTokens"],
                    output=usage["outputTokens"],
                    cached=usage.get("cachedReadTokens") or 0,
                    cache_write=usage.get("cachedWriteTokens") or 0,
                )
                yield usage_frame(
                    [
                        model_usage(
                            self.model,
                            **counts,
                            reasoning=usage.get("thoughtTokens") or 0,
                        )
                    ],
                    **counts,
                    scope="turn",
                    cumulative=False,
                    cache_in_input=False,
                    context_pct=self.context_pct,
                )
            reason = result["stopReason"]
            if reason == "cancelled" or self.stopping:
                yield frame("cancelled")
            elif reason == "end_turn":
                yield frame("final", content="")
            else:
                yield frame(
                    "error", message="Antigravity stopped before completing the turn."
                )
        finally:
            self.task = None
            self.updates = None
            interrupted = pending.cancel()
            await asyncio.gather(pending, return_exceptions=True)
            if interrupted:
                # A consumer that stopped draining cannot reuse an in-flight prompt.
                await self.rpc.close()

    async def stop(self) -> list[Frame]:
        self.stopping = True
        task, rpc = self.task, self.rpc
        if not task or not rpc:
            return [frame("cancelled")]
        try:
            async with asyncio.timeout(10):
                await rpc.send(
                    {
                        "method": "session/cancel",
                        "params": {"sessionId": self.session.native_id},
                    }
                )
                await asyncio.shield(task)
            return []
        except (TimeoutError, OSError, RuntimeError):
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await rpc.close()
            return [frame("cancelled")]

    async def close(self) -> None:
        if self.task:
            await self.stop()
        if self.rpc:
            await self.rpc.close()
