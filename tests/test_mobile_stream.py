"""The mobile viewer may reconnect while its encrypted transport stays live."""

from __future__ import annotations

import base64
import json
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import pytest
from lingcore.profiles import initialize_profile

from lingchat.mobile_stream import mobile_hello
from lingchat.server import create_app
from lingchat.wifi import Wifi
from tests.test_auth import FakeLLM
from tests.test_mobile import OWNER
from tests.test_wifi import ADDRESS, Phone


def test_prefix_falls_back_after_edit_rewind_or_session_change() -> None:
    def snapshot(
        *messages: str, session: str = "chat", cursor: str | None = None
    ) -> Any:
        frame = {
            "session": "chat",
            "history": {
                "messages": [{"role": "tool", "text": "ignore"}]
                + [{"role": "assistant", "text": text} for text in messages],
                "events": ["ignored"],
            },
        }
        mobile_hello(frame, session, cursor)
        return frame["history"]

    cursor = snapshot("a", "b")["cursor"]
    assert snapshot("a", "b", cursor=cursor)["messages"] == []
    assert snapshot("a", "b", "c", cursor=cursor)["messages"] == [
        {"role": "assistant", "text": "c"}
    ]
    assert snapshot("a", "other", cursor=cursor)["offset"] == 0
    assert snapshot("a", cursor=cursor)["offset"] == 0
    assert snapshot("a", "b", session="other", cursor=cursor)["offset"] == 0


async def test_mobile_stream_lifecycle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    channels: list[Wifi] = []

    @asynccontextmanager
    async def capture(wifi: Wifi) -> AsyncIterator[None]:
        channels.append(wifi)
        yield

    class Provider(FakeLLM):
        def __init__(self, **kwargs: Any) -> None:
            self.model = kwargs["model"]
            self.sampling = kwargs["sampling"]
            super().__init__([{"text": "later" if "transport" in kwargs else "hi!"}])

    # Exercise Daily's real catalog over the encrypted viewer without using
    # either a live provider or the developer's ChatGPT account.
    daily = initialize_profile("daily", destination=tmp_path / "daily")
    (daily / ".env").write_text(
        "LINGCORE_DAILY_BACKEND=openai\nDEEPSEEK_API_KEY=fixture\n"
        "LINGCORE_MODEL=deepseek-flash\nLINGCORE_API_KEY_ENV=DEEPSEEK_API_KEY\n"
        "LINGCORE_REASONING_EFFORT=\n"
    )
    monkeypatch.setattr("lingcore.llm.LLMClient", Provider)
    monkeypatch.setattr("lingcore.llm_responses.SIWCResponsesLLMClient", Provider)
    monkeypatch.setattr("lingcore._siwc_readiness.account_problem", lambda *_: None)
    monkeypatch.setattr(Wifi, "listen", capture)
    app = create_app(
        daily,
        auth_token="browser-only",
        mobile_wifi=ADDRESS,
        device_directory=tmp_path / "devices",
    )
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://127.0.0.1",
            headers=OWNER,
        ) as desk,
    ):
        channel = channels[0]
        invite = (await desk.post("/api/devices/invite")).json()
        payload = json.loads(invite["payload"])
        origin = payload["origin"]
        async with Phone(channel).open(origin) as p:
            await p.write(
                method="POST",
                path="/claim",
                token=payload["ticket"],
                body={"name": "iPhone"},
            )
            claim = (await p.receive())["data"]
        approval = await desk.post(
            "/api/devices/invite/" + invite["id"] + "/approve",
            json={"code": claim["code"]},
        )
        assert approval.status_code == 200
        async with Phone(channel).open(origin) as p:
            await p.write(method="POST", path="/exchange", token=claim["poll"])
            token = (await p.receive())["data"]["token"]
        first = dict(method="GET", path="/bootstrap", id=1, mux=1, token=token)
        async with Phone(channel).open(origin) as p:
            await p.write(**first)
            boot = await p.receive()
            assert boot["id"] == 1 and boot["status"] == 200
            assert boot["data"]["me"]["id"] == invite["id"]
            assert boot["data"]["today"]["timezone"]
            assert boot["data"]["inbox"]["notifications"] == []
            await p.write(method="WS", path="/ws", id=2)
            hello = (await p.receive())["frame"]
            sid = hello["session"]
            assert hello["type"] == "hello"
            assert hello["can_select_model"]
            assert hello["picker"]["efforts"] == ["low", "high", "max"]
            assert hello["picker"]["effort"] == "high"
            await p.write(
                id=2, frame={"type": "select_model", "name": "openai", "effort": "max"}
            )
            flash = (await p.receive())["frame"]
            assert flash["type"] == "model_state" and not flash["error"]
            assert flash["picker"]["effort"] == "max"
            png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ9sAAAAASUVORK5CYII="
            files = [
                {"name": "test.png", "data": png},
                {"name": "data.bin", "data": base64.b64encode(bytes(300_000)).decode()},
            ]
            await p.write(
                id=2, frame={"type": "user", "text": "Hello", "attachments": files}
            )
            assert (await p.receive())["frame"]["type"] == "upload_accepted"
            while (frame := (await p.receive())["frame"])["type"] != "final":
                assert frame["type"] not in ("turn_end", "error")
            assert frame["seq"] == 1 and frame["text"] == "hi!"
            while (await p.receive())["frame"]["type"] != "turn_end":
                pass
            await p.write(method="GET", path="/sessions", id=3)
            assert (await p.receive())["id"] == 3
            await p.write(id=2, detach=True)
            await p.write(method="WS", path="/ws", session=sid, id=4)
            history = (await p.receive())["frame"]["history"]
            assert [r["text"] for r in history["messages"]] == ["Hello", "hi!"]
            assert history["messages"][0]["attachments"] == [
                {
                    "name": "test.png",
                    "kind": "image",
                    "size": len(base64.b64decode(png)),
                },
                {"name": "data.bin", "kind": "binary", "size": 300_000},
            ]
            assert history["messages"][1]["seq"] == frame["seq"]
            await p.write(
                id=4,
                frame={
                    "type": "select_model",
                    "name": "openai-siwc",
                    "effort": None,
                    "confirm_history": True,
                },
            )
            changed = (await p.receive())["frame"]
            assert changed["type"] == "model_state" and not changed["error"]
            assert changed["picker"]["effort"] == "medium"
            assert changed["picker"]["efforts"] == ["low", "medium", "high", "xhigh"]
            await p.write(
                id=4,
                frame={
                    "type": "select_model",
                    "name": "openai-siwc",
                    "effort": "high",
                    "confirm_history": False,
                },
            )
            updated = (await p.receive())["frame"]
            assert updated["picker"]["effort"] == "high" and not updated["error"]
            await p.write(id=4, detach=True)
            await p.write(
                method="WS", path="/ws", session=sid, id=5, cursor=history["cursor"]
            )
            resumed = (await p.receive())["frame"]
            assert resumed["picker"] == updated["picker"]
            synced = resumed["history"]
            assert synced["offset"] == 2 and synced["messages"] == []
            await p.write(
                id=5,
                frame={
                    "type": "user",
                    "text": "One more",
                    "client_id": "ios-1",
                    "attachments": files[:1],
                },
            )
            assert (await p.receive())["frame"] == {
                "type": "delivery",
                "state": "sent",
                "client_id": "ios-1",
            }
            while (reply := (await p.receive())["frame"])["type"] != "final":
                assert reply["type"] not in ("turn_end", "error")
            assert reply["text"] == "later"
            while (end := (await p.receive())["frame"])["type"] != "turn_end":
                pass
            assert end["last_client_id"] == "ios-1"
            await p.write(
                id=5,
                frame={
                    "type": "select_model",
                    "name": "openai",
                    "confirm_history": True,
                },
            )
            restored = (await p.receive())["frame"]
            assert not restored["error"] and restored["picker"] == flash["picker"]
            await p.write(
                method="POST",
                path=f"/sessions/{sid}/fork",
                id=6,
                body={"through_seq": frame["seq"]},
            )
            fork = await p.receive()
            assert fork["status"] == 200
            assert fork["data"]["message_count"] == 2
            assert fork["data"]["id"] != sid
            assert (
                await desk.delete("/api/devices/" + invite["id"])
            ).status_code == 200
            assert await p.receive() == {"id": 5, "closed": 4401}
            await p.write(method="GET", path="/me", id=7)
            assert (await p.receive())["status"] == 401
        async with Phone(channel).open(origin) as p:
            await p.write(**first)
            assert (await p.receive())["status"] == 401


async def test_relay_preconnect_consumed_once_and_idle_socket_released(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import asyncio
    from unittest.mock import AsyncMock, MagicMock

    from lingchat.relay import init_key
    from lingchat.relay_client import RelayClient

    key = tmp_path / "relay.key"
    init_key(key)
    relay = RelayClient("wss://example.org", key, tmp_path / "work")
    available: asyncio.Queue[Any] = asyncio.Queue()

    async def make_socket() -> Any:
        candidate = MagicMock()
        candidate.transport.is_closing.return_value = False
        candidate.send = AsyncMock()
        candidate.close = AsyncMock()
        available.put_nowait(candidate)
        return candidate

    class Dial:
        standby = None
        create_connection = staticmethod(make_socket)

        def __await__(self):
            async def finish() -> Any:
                assert self.standby is not None
                return self.standby

            return finish().__await__()

    monkeypatch.setattr(relay, "_connect", Dial)
    handler = AsyncMock()
    monkeypatch.setattr(relay, "serve_channel", handler)
    worker = asyncio.create_task(relay._preconnect())
    try:
        first = await asyncio.wait_for(available.get(), 2)
        first.send.assert_not_called()
        await relay._stream("a" * 43)
        first.send.assert_awaited_once()
        handler.assert_awaited_once_with(first)
        first.close.assert_awaited_once()
        standby = await asyncio.wait_for(available.get(), 2)
        assert standby is not first
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)
    standby.transport.abort.assert_called_once()
    assert relay._standby is None


async def test_live_and_replay_project_for_phones_only() -> None:
    from types import SimpleNamespace

    from lingchat.live import LiveChannel

    class Viewer:
        def __init__(self, mobile: bool):
            self.state = SimpleNamespace(mobile=mobile)
            self.scope: dict[str, Any] = {}
            self.frames: list[dict[str, Any]] = []

        async def send_json(self, frame: dict[str, Any]) -> None:
            self.frames.append(frame)

    phone = Viewer(True)
    desktop = Viewer(False)
    live = LiveChannel(phone)
    history = {
        "messages": [
            {
                "role": "user",
                "text": "show",
                "attachments": [
                    {"name": "file", "size": 3, "kind": "image", "data": "PRIVATE"}
                ],
            },
            {"role": "tool", "text": "PRIVATE"},
        ]
    }
    live.begin(history)
    call = {
        "type": "tool_call",
        "id": "a",
        "name": "calendar_add",
        "arguments": {"title": "PRIVATE"},
    }
    result = {
        "type": "tool_result",
        "id": "a",
        "name": "calendar_add",
        "ok": False,
        "content": "PRIVATE",
        "attachments": [{"data": "PRIVATE"}],
    }
    approval = {
        "type": "confirm",
        "id": "b",
        "kind": "shell",
        "runner": "sandbox",
        "command": "git status",
        "allowlist_pattern": "PRIVATE",
    }
    for frame in (
        call,
        {"type": "tool_progress", "id": "a", "payload": "PRIVATE"},
        result,
    ):
        await live.send(frame, replay=True)
    await live.send(approval)
    await live.send({"type": "monitor", "history": history, "text": "PRIVATE"})
    assert phone.frames[:2] == [
        {"type": "tool_call", "id": "a", "name": "calendar_add"},
        {"type": "tool_result", "id": "a", "name": "calendar_add", "ok": False},
    ]
    assert phone.frames[2] == {
        k: v for k, v in approval.items() if k != "allowlist_pattern"
    }
    assert phone.frames[3]["type"] == "monitor"
    for viewer in (phone, desktop):
        await live.attach(
            viewer,
            lambda: {"type": "hello", "session": "s", "workspace": "PRIVATE"},
            lambda: history,
            lambda: [approval],
        )
    assert phone.frames[-1]["replay"] == phone.frames[:2]
    assert phone.frames[-1]["approvals"] == [phone.frames[2]]
    assert "PRIVATE" not in json.dumps(phone.frames)
    full = desktop.frames[0]
    assert full["replay"][0] == call and full["replay"][2] == result
    assert full["replay"][1]["payload"] == "PRIVATE"
    assert full["history"] == history and full["approvals"] == [approval]
