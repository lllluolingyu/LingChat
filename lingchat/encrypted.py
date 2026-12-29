"""The shared Noise channel and restricted mobile API for Wi-Fi and relay."""

from __future__ import annotations

import asyncio
import json
import re
import sqlite3
from abc import ABC, abstractmethod
from contextlib import AbstractAsyncContextManager
from typing import Any

from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA65PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from fastapi import FastAPI
from lingcore.errors import ConfigError
from noise.connection import Keypair, NoiseConnection
from starlette.types import Message, Scope
from websockets.asyncio.connection import Connection
from websockets.exceptions import ConnectionClosed

from lingchat import hybrid
from lingchat.mobile import API

_CHUNK = 60_000
_LIMIT = 16 * 1024 * 1024
_REQUEST = re.compile(
    r"/(?:claim|exchange|me|bootstrap|today|health|inbox|sessions(?:/[a-f0-9]{32}/fork)?|ws)"
)


class EncryptedMobile(ABC):
    """Pair over the hybrid channel. Honor v1 only for untouched legacy grants."""

    address: str
    label: str
    invite_type: str
    pinned_origin: str
    relay_status: str | None = None

    def __init__(self) -> None:
        self.app = FastAPI(openapi_url=None, redirect_slashes=False)

    @abstractmethod
    def listen(self) -> AbstractAsyncContextManager[None]: ...

    def load_identity(self, db: sqlite3.Connection) -> None:
        pin = self._identity(db)
        try:
            self._signer, signing_pin = hybrid.load_signer(db)
        except UnsupportedAlgorithm:
            raise ConfigError(
                "Mobile connections require ML-KEM and ML-DSA support. "
                "Use the pinned cryptography wheel with OpenSSL 3.5 or newer."
            ) from None
        except (ValueError, TypeError):
            raise ConfigError(
                "Cannot load the mobile signing identity. Restore the private device database."
            ) from None
        self.pinned_origin = self._pin_address(db, f"{pin}.{signing_pin}")

    @abstractmethod
    def _pin_address(self, db: sqlite3.Connection, pin: str) -> str: ...

    def _identity(self, db: sqlite3.Connection) -> str:
        # The private device database for this host and address is outside the
        # agent workspace. Keep the pin stable across restarts.
        db.execute(
            "CREATE TABLE IF NOT EXISTS wifi_identity (id INTEGER PRIMARY KEY, secret BLOB NOT NULL)"
        )
        db.execute(
            "INSERT OR IGNORE INTO wifi_identity VALUES(1,?)",
            (X25519PrivateKey.generate().private_bytes_raw(),),
        )
        self._key: bytes = db.execute(
            "SELECT secret FROM wifi_identity WHERE id=1"
        ).fetchone()[0]
        pub = X25519PrivateKey.from_private_bytes(self._key).public_key()
        return pub.public_bytes_raw().hex()

    async def serve_channel(self, ws: Connection) -> None:
        channel = _Channel(ws)
        try:
            async with asyncio.timeout(10):
                await channel.handshake(self._key, self._signer)
                request = json.loads(await channel.read(65535))
                scope, body = self._scope(request, hybrid_channel=channel.hybrid)
            if request.get("mux") == 1:
                from lingchat.mobile_stream import serve_stream

                await serve_stream(self, channel, request)
            elif scope["type"] == "websocket":
                await self.app(scope, channel.receive, channel.send)
            else:
                await channel.http(self.app, scope, body)
        except ConnectionClosed:
            return
        except Exception:
            # Do not log frames, failed handshakes, or credentials.
            await ws.close(1008)

    def _scope(
        self, request: dict[str, Any], *, hybrid_channel: bool
    ) -> tuple[Scope, bytes]:
        method, path, token = request["method"], request["path"], request["token"]
        if (
            method not in ("GET", "POST", "DELETE", "WS")
            or (not hybrid_channel and path in ("/claim", "/exchange"))
            or not _REQUEST.fullmatch(path)
            or (method == "WS") != (path == "/ws")
            or not re.fullmatch("[A-Za-z0-9_-]{43}", token)
        ):
            raise ValueError
        session = request.get("session")
        if session is not None and (
            method != "WS" or not re.fullmatch("[a-f0-9]{32}", session)
        ):
            raise ValueError
        body = json.dumps(request["body"]).encode() if "body" in request else b""
        return {
            "type": "websocket" if method == "WS" else "http",
            "scheme": "ws" if method == "WS" else "http",
            "http_version": "1.1",
            "method": method,
            "path": API + path,
            "query_string": ("session=" + session).encode() if session else b"",
            "headers": [
                (b"host", self.address.encode()),
                (b"content-type", b"application/json"),
                (b"authorization", b"Bearer " + token.encode()),
            ],
            "lingchat.encrypted": self,
            "lingchat.hybrid": hybrid_channel,
        }, body


class _Channel:
    def __init__(self, ws: Connection):
        self.ws = ws
        self.noise = NoiseConnection.from_name(b"Noise_IK_25519_ChaChaPoly_BLAKE2b")
        self._lock = asyncio.Lock()
        self._connected = False
        self.hybrid = False

    async def handshake(self, key: bytes, signer: MLDSA65PrivateKey) -> None:
        self.noise.set_as_responder()
        self.noise.set_keypair_from_private_bytes(Keypair.STATIC, key)
        self.noise.start_handshake()
        hello = await self.ws.recv()
        if not isinstance(hello, bytes) or len(hello) not in (
            96,
            96 + len(hybrid.PREFIX) + hybrid.PUBLIC_BYTES,
        ):
            raise ValueError
        payload = bytes(self.noise.read_message(hello))
        if not payload:
            # Pre-upgrade devices only. No pairing, no upgraded grants.
            await self.ws.send(bytes(self.noise.write_message()))
            return
        self.noise = await hybrid.upgrade(self.ws, self.noise, signer, payload)
        self.hybrid = True

    async def read(self, limit: int = _LIMIT) -> bytes:
        data = bytearray()
        while True:
            record = self.noise.decrypt(await self.ws.recv())
            if not record or record[0] not in (0, 1) or len(record) > _CHUNK + 1:
                raise ValueError
            data.extend(record[1:])
            if len(data) > limit or (not record[0] and len(record) != _CHUNK + 1):
                raise ValueError
            if record[0]:
                return bytes(data)

    async def write(self, data: bytes) -> None:
        # Noise messages have a 65535-byte ceiling. Authenticate the final
        # marker as part of each record and serialize concurrent chat events.
        if len(data) > _LIMIT:
            raise ValueError
        async with self._lock:
            for i in range(0, len(data), _CHUNK):
                final = bytes([i + _CHUNK >= len(data)])
                await self.ws.send(self.noise.encrypt(final + data[i : i + _CHUNK]))

    async def packet(self, data: dict[str, Any]) -> None:
        await self.write(
            json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode()
        )

    async def http(
        self, app: FastAPI, scope: Scope, body: bytes, ident: int | None = None
    ) -> int:
        status = 500

        async def receive() -> Message:
            return {"type": "http.request", "body": body}

        async def send(event: Message) -> None:
            nonlocal status
            if event["type"] == "http.response.start":
                status = event["status"]
            elif event["type"] == "http.response.body":
                if event.get("more_body"):
                    raise ValueError
                reply = {"status": status, "data": json.loads(event["body"])}
                if ident is not None:
                    reply["id"] = ident
                await self.packet(reply)

        await app(scope, receive, send)
        return status

    async def receive(self) -> Message:
        if not self._connected:
            self._connected = True
            return {"type": "websocket.connect"}
        try:
            return {"type": "websocket.receive", "text": (await self.read()).decode()}
        except ConnectionClosed:
            return {"type": "websocket.disconnect", "code": 1001}

    async def send(self, event: Message) -> None:
        if event["type"] == "websocket.send":
            await self.write(event["text"].encode())
        elif event["type"] == "websocket.close":
            await self.ws.close(event.get("code", 1000))
