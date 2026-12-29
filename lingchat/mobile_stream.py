"""One authenticated mobile connection with short requests and one chat viewer."""

from __future__ import annotations

import asyncio
import hashlib
import json
from typing import TYPE_CHECKING, Any

from starlette.types import Message, Scope

if TYPE_CHECKING:
    from lingchat.encrypted import EncryptedMobile, _Channel


def _cursor(rows: list[dict[str, Any]]) -> str:
    encoded = json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode()
    return f"{len(rows)}.{hashlib.sha256(encoded).hexdigest()}"


def mobile_hello(
    frame: dict[str, Any], session: str | None, cursor: str | None
) -> None:
    """Only reuse a verified display prefix. Edits and rewinds force a snapshot."""
    persistent = frame["history"].get("persistent", True)
    rows: list[dict[str, Any]] = []
    for row in frame["history"]["messages"]:
        role = row["role"]
        if role != "user" and not (role == "assistant" and row.get("text")):
            continue
        item = {"role": role, "text": row.get("text") or ""}
        if role == "user" and row.get("name"):
            item["synthetic"] = True
        # In-memory history uses display indexes, which can't anchor a fork.
        if (
            persistent
            and role == "assistant"
            and not row.get("tool_calls")
            and "seq" in row
        ):
            item["seq"] = row["seq"]
        if row.get("attachments"):
            # Never echo image bytes, local paths or model-only ingest context.
            item["attachments"] = [
                {key: file[key] for key in ("name", "size", "kind")}
                for file in row["attachments"]
            ]
        rows.append(item)
    current = _cursor(rows)
    offset = 0
    if cursor and session == frame["session"]:
        count = cursor.partition(".")[0]
        if count.isascii() and count.isdigit() and len(count) <= 9:
            n = int(count)
            if n <= len(rows) and cursor == (
                current if n == len(rows) else _cursor(rows[:n])
            ):
                offset = n
    frame["history"] = {"messages": rows[offset:], "offset": offset, "cursor": current}


class _Viewer:
    """Bridge a logical chat to the usual ASGI endpoint, including revocation."""

    def __init__(self, channel: _Channel, request: dict[str, Any]) -> None:
        self.channel = channel
        self.ident = request["id"]
        self.session = request.get("session")
        self.cursor = request.get("cursor")
        if self.cursor is not None and (
            not isinstance(self.cursor, str) or len(self.cursor) > 80
        ):
            raise ValueError
        self.incoming: asyncio.Queue[Message] = asyncio.Queue(1)
        self.incoming.put_nowait({"type": "websocket.connect"})
        self.closed = False

    async def send(self, event: Message) -> None:
        if self.closed:
            raise OSError("Viewer detached")
        if event["type"] == "websocket.send":
            frame = json.loads(event["text"])
            await self.channel.packet({"id": self.ident, "frame": frame})
        elif event["type"] == "websocket.close":
            self.closed = True
            if not self.incoming.full():
                self.incoming.put_nowait({"type": "websocket.disconnect", "code": 1001})
            await self.channel.packet(
                {"id": self.ident, "closed": event.get("code", 1000)}
            )

    async def run(self, host: EncryptedMobile, scope: Scope) -> None:
        try:
            scope["lingchat.history"] = (self.session, self.cursor)
            await host.app(scope, self.incoming.get, self.send)
        finally:
            if not self.closed:
                await self.send({"type": "websocket.close", "code": 1001})


async def serve_stream(
    host: EncryptedMobile, channel: _Channel, first: dict[str, Any]
) -> None:
    # No retries or pending mutation queue. The normal ASGI dependencies
    # recheck the device grant on every operation, including chat attach.
    token = first["token"]
    viewer: _Viewer | None = None
    task: asyncio.Task[None] | None = None
    last = 0

    async def detach() -> None:
        if viewer is not None and task is not None:
            viewer.closed = True
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    request = first
    try:
        while True:
            ident = request.get("id")
            if type(ident) is not int or not 0 < ident <= 2**53 - 1:
                raise ValueError
            if "frame" in request or "detach" in request:
                if viewer is not None and viewer.ident == ident:
                    if "detach" in request:
                        await detach()
                        viewer = None
                    elif not viewer.closed:
                        # Backpressure bounds queued uploads to one chat frame.
                        async with asyncio.timeout(5):
                            await viewer.incoming.put(
                                {
                                    "type": "websocket.receive",
                                    "text": json.dumps(
                                        request["frame"], ensure_ascii=False
                                    ),
                                }
                            )
            else:
                if ident <= last or request.get("path") in ("/claim", "/exchange"):
                    raise ValueError
                last = ident
                scope, body = host._scope(
                    {**request, "token": token}, hybrid_channel=channel.hybrid
                )
                if scope["type"] == "websocket":
                    await detach()
                    viewer = _Viewer(channel, request)
                    task = asyncio.create_task(viewer.run(host, scope))
                else:
                    async with asyncio.timeout(12):
                        status = await channel.http(host.app, scope, body, ident)
                    if status == 401 or request["method"] == "DELETE":
                        return
            # A quiet chat may be waiting for an approval or streaming output.
            # Keep it attached until the phone closes, disconnects or expires.
            chatting = viewer is not None and not viewer.closed
            del request
            async with asyncio.timeout(None if chatting else 300):
                packet = (
                    await channel.read() if chatting else await channel.read(65_535)
                )
            request = json.loads(packet)
            if len(packet) > 65_535 and "frame" not in request:
                raise ValueError
            if len(packet) > 256_000 and request["frame"].get("type") != "user":
                raise ValueError
            del packet
    finally:
        await detach()


# Only these fields are meaningful to the paired client. In particular,
# progress payloads are arbitrary plugin data, even on an otherwise safe tool.
_FRAME_FIELDS: dict[str, str] = {
    "hello": "session title profile_id can_steer commands picker can_select_model "
    "turn_id queued_steer active_command last_client_id recent_client_ids running",
    "confirm": "id command kind runner network",
    "tool_call": "id name",
    "tool_result": "id name ok",
    "text": "text",
    "final": "text seq command status",
    "error": "message",
    "usage": "model input output cached reasoning scope cache_in_input purpose",
    "timing": "started_at ended_at elapsed_ms model_ms",
    "stream_retry": "attempt max_attempts discarded_chars",
    "delivery": "client_id state",
    "cancelled": "steered",
    "turn_end": "last_client_id",
    "steer_started": "client_id",
    "steer_queued": "client_id text",
    "steer_received": "client_id",
    "steer_returned": "client_id text",
    "steer_rejected": "client_id",
    "model_state": "picker error",
    "monitor": "turn_id",
    "turn_busy": "",
    "upload_accepted": "",
    "home_inbox": "",
    "stop_ignored": "",
}


def mobile_frame(
    wire: dict[str, Any], session: str | None = None, cursor: str | None = None
) -> dict[str, Any] | None:
    """Project at send time. Keep the desktop replay and pending decisions intact."""
    kind = wire.get("type", "")
    if kind not in _FRAME_FIELDS:
        return None
    frame = {"type": kind}
    frame.update({k: wire[k] for k in _FRAME_FIELDS[kind].split() if k in wire})
    if (
        kind in ("hello", "monitor", "steer_started")
        and wire.get("history") is not None
    ):
        frame["history"] = wire["history"]
        mobile_hello(frame, session, cursor if kind == "hello" else None)
    if kind == "hello":
        for field in ("replay", "approvals"):
            frame[field] = [
                view
                for item in wire.get(field, [])
                if (view := mobile_frame(item)) is not None
            ]
    return frame
