"""Exercise encrypted mobile traffic against a test profile with an in-memory socket."""

import asyncio
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace

import httpx
import pytest
from lingcore.errors import ConfigError
from websockets.exceptions import ConnectionClosedOK

from lingchat.__main__ import main
from lingchat.server import create_app
from lingchat.wifi import Wifi
from tests.hybrid_client import mobile_session
from tests.test_auth import FakeLLM, _write_profile
from tests.test_mobile import OWNER

ADDRESS = "192.168.10.9:8765"


@pytest.mark.parametrize(
    "value",
    [
        "0.0.0.0",
        "127.0.0.1",
        "example.org",
        "8.8.8.8",
        "100.128.1.2",
        "10.0.0.1:443",
        "10.0.0.1:",
        "10.0.0.1:65536",
    ],
)
def test_private_address_required(value):
    with pytest.raises(ConfigError):
        Wifi(value)


def test_explicit_interface_and_local_admin():
    assert Wifi("192.168.10.9").address == ADDRESS
    assert Wifi("100.64.0.9:17777").port == 17777
    assert (
        main(
            [
                "-p",
                "unused",
                "--host",
                "0.0.0.0",
                "--allow-remote",
                "--mobile-wifi",
                ADDRESS,
            ]
        )
        == 2
    )
    with pytest.raises(SystemExit):
        main(
            [
                "-p",
                "unused",
                "--mobile-wifi",
                ADDRESS,
                "--mobile-origin",
                "https://chat.test",
            ]
        )


class Phone:
    remote_address = ("192.168.10.16", 7777)
    request = SimpleNamespace(path="/api/mobile/v1/wifi", headers={"Host": ADDRESS})

    def __init__(self, wifi):
        self.wifi = wifi
        self.up = asyncio.Queue()
        self.down = asyncio.Queue()

    async def recv(self):
        message = await self.up.get()
        if message is None:
            raise ConnectionClosedOK(None, None)
        return message

    async def send(self, frame):
        await self.down.put(frame)

    async def close(self, code):
        await self.down.put(code)
        await self.up.put(None)

    async def receive(self):
        data = bytearray()
        while True:
            frame = await asyncio.wait_for(self.down.get(), 2)
            if isinstance(frame, int):
                return frame
            part = self.noise.decrypt(frame)
            data.extend(part[1:])
            if part[0]:
                return json.loads(data)

    async def write(self, **message):
        data = json.dumps(message).encode()
        for start in range(0, len(data), 60000):
            last = bytes([start + 60000 >= len(data)])
            await self.up.put(self.noise.encrypt(last + data[start : start + 60000]))

    @asynccontextmanager
    async def open(self, origin, legacy=False):
        task = asyncio.create_task(self.wifi._handle(self))
        try:
            self.noise = await asyncio.wait_for(
                mobile_session(
                    origin.split("/")[-1], self.up.put, self.down.get, legacy=legacy
                ),
                2,
            )
            yield self
        finally:
            await self.up.put(None)
            await asyncio.wait_for(task, 2)


async def test_wifi_pair_chat_revoke_and_restart(monkeypatch, tmp_path):
    routers = []

    @asynccontextmanager
    async def capture(wifi):
        routers.append(wifi)
        yield

    monkeypatch.setattr(Wifi, "listen", capture)
    profile = _write_profile(tmp_path, [])

    def server():
        return create_app(
            profile,
            auth_token="browser-only",
            mobile_wifi=ADDRESS,
            device_directory=tmp_path / "devices",
            llm_factory=lambda: FakeLLM([{"text": "hello"}]),
        )

    app = server()
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://127.0.0.1",
            headers=OWNER,
        ) as desk,
    ):
        wifi = routers[0]
        assert (await desk.get("/api/mobile/v1/me")).status_code == 404
        invitation = (await desk.post("/api/devices/invite")).json()
        payload = json.loads(invitation["payload"])
        origin = payload["origin"]
        assert payload["type"] == "lingchat-pair-wifi-v2"
        assert origin.startswith("lingchat-wifi://" + ADDRESS + "/")

        async def call(token, path, method="GET", **data):
            async with Phone(wifi).open(origin) as phone:
                await phone.write(method=method, path=path, token=token, **data)
                return await phone.receive()

        async with Phone(wifi).open(origin, legacy=True) as old:
            await old.write(
                method="POST",
                path="/claim",
                token=payload["ticket"],
                body={"name": "old"},
            )
            assert await old.receive() == 1008
        assert await call(payload["ticket"], "/api/devices") == 1008
        result = await call(
            payload["ticket"], "/claim", "POST", body={"name": "iPhone"}
        )
        assert result["status"] == 200
        poll = result["data"]["poll"]
        assert (await call(poll, "/exchange", "POST"))["data"] == {"pending": True}
        decision = await desk.post(
            f"/api/devices/invite/{invitation['id']}/approve",
            json={"code": result["data"]["code"]},
        )
        assert decision.status_code == 200
        token = (await call(poll, "/exchange", "POST"))["data"]["token"]
        async with Phone(wifi).open(origin, legacy=True) as old:
            await old.write(method="GET", path="/me", token=token)
            assert (await old.receive())["status"] == 401
        assert (await call(token, "/me"))["data"]["id"] == invitation["id"]
        # The encrypted channel forwards health to the authenticated app, even
        # when the host profile has no Home. Management stays off the wire.
        assert (await call(token, "/health"))["status"] == 404
        assert await call(token, "/service/restart") == 1008
        assert (await call(poll, "/exchange", "POST"))["status"] == 410
        async with Phone(wifi).open(origin) as chat:
            await chat.write(method="WS", path="/ws", token=token)
            first = await chat.receive()
            assert first["type"] == "hello"
            await chat.write(type="user", text="Hi")
            while (event := await chat.receive())["type"] != "final":
                assert event["type"] != "turn_end"
            assert event["text"] == "hello"
            assert (
                await desk.delete("/api/devices/" + invitation["id"])
            ).status_code == 200
            while isinstance((end := await chat.receive()), dict):
                pass
            assert end == 4401
        assert (await call(token, "/me"))["status"] == 401
        async with Phone(wifi).open(origin) as large:
            # The server limits the first (API) request to 65535 bytes.
            await large.write(
                method="POST", path="/inbox", token=token, body="large" * 20000
            )
            assert await large.receive() == 1008
    again = server()
    async with again.router.lifespan_context(again):
        assert routers[-1].pinned_origin == origin
