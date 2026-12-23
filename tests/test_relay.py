"""Test the relay with loopback sockets and a temporary TLS identity only."""

from __future__ import annotations

import asyncio
import datetime as dt
import ipaddress
import json
import os
import secrets
import ssl
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from lingcore.config import AgentProfile, LLMCfg
from lingcore.errors import ConfigError
from noise.connection import Keypair, NoiseConnection
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

from lingchat.__main__ import main
from lingchat.relay import (
    PATH,
    PHONE_PONG_TIMEOUT,
    PROXY_KEEPALIVE,
    Relay,
    init_key,
    read_key,
)
from lingchat.relay_client import RelayClient
from lingchat.server import create_app
from tests.test_auth import FakeLLM, _write_profile
from tests.test_mobile import OWNER


def tls_fixture(tmp_path: Path) -> ssl.SSLContext:
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "localhost")])
    now = dt.datetime.now(dt.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - dt.timedelta(minutes=5))
        .not_valid_after(now + dt.timedelta(hours=1))
        .add_extension(
            x509.SubjectAlternativeName(
                [x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]
            ),
            critical=False,
        )
        .sign(key, hashes.SHA256())
    )
    crt = tmp_path / "cert.pem"
    pem = tmp_path / "key.pem"
    crt.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    pem.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(crt, pem)
    return ctx


def test_registration_key_and_origin(tmp_path):
    key = tmp_path / "relay.key"
    init_key(key)
    assert len(read_key(key)) == 43
    with pytest.raises(FileExistsError):
        init_key(key)
    if os.name == "posix":
        key.chmod(0o644)
        with pytest.raises(ValueError, match="private"):
            read_key(key)
        key.chmod(0o600)
    for origin in [
        "ws://example.org",
        "https://example.org",
        "wss://user@host",
        "wss://host/path",
        "wss://host?ticket=1",
        "wss://host#anchor",
    ]:
        with pytest.raises(ConfigError):
            RelayClient(origin, key, tmp_path / "ws")
    with pytest.raises(ConfigError):
        RelayClient("wss://example.org", key, tmp_path)
    assert (
        main(
            [
                "-p",
                "unused",
                "--mobile-relay",
                "wss://example.org",
                "--relay-key-file",
                str(key),
                "--allow-remote",
                "--host",
                "0.0.0.0",
            ]
        )
        == 2
    )
    with pytest.raises(SystemExit):
        main(["-p", "unused", "--mobile-relay", "wss://example.org"])
    with pytest.raises(SystemExit):
        main(["-p", "unused", "--relay-key-file", str(key)])
    key.write_text("short")
    with pytest.raises(ValueError):
        read_key(key)


async def test_loopback_service_and_registration(tmp_path):
    key = secrets.token_urlsafe(32)
    route = secrets.token_urlsafe(32)
    relay = Relay(key)
    async with relay.listen(0) as server, asyncio.timeout(6):
        host, port = server.sockets[0].getsockname()
        assert host == "127.0.0.1"
        url = f"ws://{host}:{port}" + PATH
        async with httpx.AsyncClient(
            base_url=f"http://{host}:{port}", trust_env=False
        ) as http:
            assert (await http.get("/healthz")).text == "ok\n"
            for path in ["/", "/api/devices", PATH + "?unexpected=1"]:
                assert (await http.get(path)).status_code == 404
        for intro in [
            f"host {route} wrong",
            f"join {route}",
            f"accept {route} {key}",
            "unexpected",
        ]:
            async with connect(url, proxy=None) as ws:
                await ws.send(intro)
                with pytest.raises(ConnectionClosed):
                    await ws.recv()
        assert not relay.hosts
        async with connect(url, proxy=None) as control:
            await control.send(f"host {route} {key}")
            assert await control.recv() == "ready"
            async with connect(url, proxy=None) as other:
                await other.send(f"host {route} {key}")
                with pytest.raises(ConnectionClosed):
                    await other.recv()
            async with connect(url, proxy=None) as phone:
                await phone.send(f"join {route}")
                offer = await control.recv()
                assert offer.startswith("connect ")
                await control.close()
                with pytest.raises(ConnectionClosed):
                    await phone.recv()
    assert not relay.hosts and not relay.waiting


async def test_only_bridged_phone_can_pause_pongs(monkeypatch):
    assert PHONE_PONG_TIMEOUT >= 300
    assert 0 < PROXY_KEEPALIVE < 75
    monkeypatch.setattr("lingchat.relay.PROXY_KEEPALIVE", 0.04)
    key = secrets.token_urlsafe(32)
    route = secrets.token_urlsafe(32)
    relay = Relay(key)
    async with (
        serve(
            relay.handle, "127.0.0.1", 0, ping_interval=0.1, ping_timeout=0.1
        ) as server,
        asyncio.timeout(6),
    ):
        url = f"ws://127.0.0.1:{server.sockets[0].getsockname()[1]}" + PATH
        async with (
            connect(url, proxy=None) as control,
            connect(url, proxy=None) as phone,
            connect(url, proxy=None) as peer,
        ):
            await control.send(f"host {route} {key}")
            assert await control.recv() == "ready"
            await phone.send(f"join {route}")
            offer = await control.recv()
            await peer.send(f"accept {offer.split()[1]} {key}")
            await phone.send(b"hello")
            assert await peer.recv() == b"hello"
            for conn in server.connections:
                expected = (
                    PHONE_PONG_TIMEOUT
                    if conn.remote_address == phone.local_address
                    else 0.1
                )
                assert conn.ping_timeout == expected
            # Suspend the client's WebSocket processing. Normal heartbeat
            # deadlines would close the stream before the app gets back.
            phone.transport.pause_reading()
            try:
                await asyncio.sleep(0.35)
                await peer.send(b"waiting")
            finally:
                phone.transport.resume_reading()
            assert await phone.recv() == b"waiting"
            await phone.send(b"resumed")
            assert await peer.recv() == b"resumed"
    assert not relay.hosts and not relay.waiting and not relay._counts


@pytest.mark.parametrize("expected", ["certificate", "rejected"])
async def test_unavailable_relay_keeps_desktop_running(tmp_path, monkeypatch, expected):
    key = tmp_path / "relay.key"
    init_key(key)
    relay = Relay(secrets.token_urlsafe(32))
    ctx = tls_fixture(tmp_path)
    if expected == "rejected":
        monkeypatch.setenv("SSL_CERT_FILE", str(tmp_path / "cert.pem"))
    async with (
        serve(
            relay.handle, "127.0.0.1", 0, ssl=ctx, process_request=relay.check
        ) as server,
        asyncio.timeout(8),
    ):
        app = create_app(
            _write_profile(tmp_path, []),
            auth_token="browser-only",
            mobile_relay=f"wss://127.0.0.1:{server.sockets[0].getsockname()[1]}",
            relay_key_file=key,
            device_directory=tmp_path / "devices",
        )
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url="http://127.0.0.1",
                headers=OWNER,
            ) as admin,
        ):
            while (status := (await admin.get("/api/devices")).json())[
                "relay_status"
            ] == "connecting":
                await asyncio.sleep(0.01)
            assert status["relay_status"] == expected
            assert not relay.hosts
            assert (await admin.post("/api/devices/invite")).status_code == 503
            assert (await admin.get("/api/sessions")).status_code == 200


async def test_wss_host_pairing_chat_and_revocation(tmp_path, monkeypatch):
    key = tmp_path / "relay.key"
    init_key(key)
    relay = Relay(read_key(key))
    ctx = tls_fixture(tmp_path)
    monkeypatch.setenv("SSL_CERT_FILE", str(tmp_path / "cert.pem"))
    async with (
        serve(
            relay.handle,
            "127.0.0.1",
            0,
            ssl=ctx,
            process_request=relay.check,
            compression=None,
        ) as server,
        asyncio.timeout(18),
    ):
        endpoint = "wss://127.0.0.1:" + str(server.sockets[0].getsockname()[1])
        profile = AgentProfile.load(_write_profile(tmp_path, []))
        profile.llm = LLMCfg(backend="openai-siwc", model="first")

        def app_for_host():
            return create_app(
                profile,
                auth_token="browser-only",
                mobile_relay=endpoint,
                relay_key_file=key,
                device_directory=tmp_path / "devices",
                llm_factory=lambda: FakeLLM([{"text": "Relayed answer"}]),
            )

        @asynccontextmanager
        async def desktop():
            app = app_for_host()
            async with (
                app.router.lifespan_context(app),
                httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=app),
                    base_url="http://127.0.0.1",
                    headers=OWNER,
                ) as admin,
            ):
                while (await admin.get("/api/devices")).json()[
                    "relay_status"
                ] != "online":
                    await asyncio.sleep(0.01)
                yield admin

        @asynccontextmanager
        async def session(token, path, method="GET", **params):
            async with connect(endpoint + PATH, proxy=None, compression=None) as ws:
                await ws.send("join " + route)
                channel = NoiseConnection.from_name(
                    b"Noise_IK_25519_ChaChaPoly_BLAKE2b"
                )
                channel.set_as_initiator()
                channel.set_keypair_from_private_bytes(
                    Keypair.STATIC, secrets.token_bytes(32)
                )
                channel.set_keypair_from_public_bytes(
                    Keypair.REMOTE_STATIC, bytes.fromhex(pin)
                )
                channel.start_handshake()
                await ws.send(bytes(channel.write_message()))
                assert not channel.read_message(await ws.recv())

                async def send(**data):
                    await ws.send(channel.encrypt(b"\x01" + json.dumps(data).encode()))

                async def receive():
                    record = channel.decrypt(await ws.recv())
                    assert record[0] == 1
                    return json.loads(record[1:])

                await send(token=token, path=path, method=method, **params)
                yield send, receive

        async def call(*args, **kwargs):
            async with session(*args, **kwargs) as (_, receive):
                return await receive()

        async with desktop() as admin:
            result = (await admin.post("/api/devices/invite")).json()
            payload = json.loads(result["payload"])
            assert payload["type"] == "lingchat-pair-relay-v1"
            assert read_key(key) not in result["payload"]
            assert "browser-only" not in result["payload"]
            _, route, pin = payload["origin"].rsplit("/", 2)
            assert route in relay.hosts
            with pytest.raises(ConnectionClosed):
                await call(payload["ticket"], "/api/devices")
            response = await call(
                payload["ticket"], "/claim", "POST", body={"name": "iPhone"}
            )
            assert response["status"] == 200
            claim = response["data"]
            assert (await call(claim["poll"], "/exchange", "POST"))["data"] == {
                "pending": True
            }
            assert (
                await admin.post(
                    "/api/devices/invite/" + result["id"] + "/approve",
                    json={"code": claim["code"]},
                )
            ).status_code == 200
            token = (await call(claim["poll"], "/exchange", "POST"))["data"]["token"]
            first = (await call(token, "/me"))["data"]
            assert first["id"] == result["id"]
            control = relay.hosts[route]
            await control.close(1012)
            while relay.hosts.get(route) in (None, control):
                await asyncio.sleep(0.025)
            assert (await call(token, "/me"))["status"] == 200

        # Restart with a different profile. The phone keeps using its
        # original relay route, pinned server identity and device approval.
        profile.name = "another"
        profile.workspace = str(tmp_path / "new-workspace")
        profile.llm = LLMCfg(
            backend="openai-siwc", model="second", transport="websocket"
        )
        async with desktop() as admin:
            assert route in relay.hosts
            second = (await call(token, "/me"))["data"]
            assert second["id"] == first["id"]
            assert second["profile"] == "another"
            assert second["profile_id"] != first["profile_id"]
            async with session(token, "/ws", "WS") as (send, receive):
                hello = await receive()
                assert hello["type"] == "hello"
                assert hello["profile_id"] == second["profile_id"]
                await send(type="user", text="Test")
                while (event := await receive())["type"] != "final":
                    assert event["type"] != "turn_end"
                assert event["text"] == "Relayed answer"
                assert (await call(token, "/sessions"))["status"] == 200
                assert (
                    await admin.delete("/api/devices/" + result["id"])
                ).status_code == 200
                with pytest.raises(ConnectionClosed):
                    while True:
                        await receive()
            assert (await call(token, "/me"))["status"] == 401
    assert not relay.waiting and not relay.hosts
