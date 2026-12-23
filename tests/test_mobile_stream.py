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

    monkeypatch.setattr(Wifi, "listen", capture)
    app = create_app(
        initialize_profile("daily", destination=tmp_path / "daily"),
        auth_token="browser-only",
        mobile_wifi=ADDRESS,
        device_directory=tmp_path / "devices",
        llm_factory=lambda: FakeLLM([{"text": "hi!"}, {"text": "later"}]),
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
            await p.write(id=4, detach=True)
            await p.write(
                method="WS", path="/ws", session=sid, id=5, cursor=history["cursor"]
            )
            synced = (await p.receive())["frame"]["history"]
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
            while (end := (await p.receive())["frame"])["type"] != "turn_end":
                pass
            assert end["last_client_id"] == "ios-1"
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
