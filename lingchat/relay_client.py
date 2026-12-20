"""Outbound desktop connector for a user-operated LingChat relay."""

from __future__ import annotations

import asyncio
import secrets
import sqlite3
import ssl
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from lingcore.errors import ConfigError
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed, WebSocketException

from lingchat.devices import mobile_origin
from lingchat.encrypted import EncryptedMobile
from lingchat.relay import ID, LIMIT, PATH, read_key


class _DirectConnect(connect):
    # Registration credentials belong only to the configured TLS endpoint.
    def process_redirect(self, exc: Exception) -> Exception:
        return exc


class RelayClient(EncryptedMobile):
    invite_type = "lingchat-pair-relay-v1"

    def __init__(self, origin: str, key_file: Path, workspace: Path):
        super().__init__()
        try:
            if not origin.startswith("wss://"):
                raise ValueError
            authority = mobile_origin("https://" + origin[6:]).removeprefix("https://")
        except (ConfigError, ValueError) as exc:
            raise ConfigError(
                "--mobile-relay requires a wss:// origin without a path, credentials, query or fragment"
            ) from exc
        if key_file.resolve().is_relative_to(workspace.resolve()):
            raise ConfigError("Keep the relay key outside the agent workspace")
        try:
            self._registration = read_key(key_file)
        except (OSError, ValueError) as exc:
            raise ConfigError(f"Cannot read --relay-key-file: {exc}") from exc
        self.authority = authority
        self.address = "wss://" + authority
        self.label = "Relay · " + authority
        self.relay_status = "connecting"
        self._streams: set[asyncio.Task[None]] = set()

    def _pin_address(self, db: sqlite3.Connection, pin: str) -> str:
        # Separate from registration and device credentials. Stable over
        # restarts, scoped to this profile, workspace and relay authority.
        db.execute(
            "CREATE TABLE IF NOT EXISTS relay_route (id INTEGER PRIMARY KEY, route TEXT NOT NULL)"
        )
        db.execute(
            "INSERT OR IGNORE INTO relay_route VALUES(1,?)",
            (secrets.token_urlsafe(32),),
        )
        self._route: str = db.execute(
            "SELECT route FROM relay_route WHERE id=1"
        ).fetchone()[0]
        return f"lingchat-relay://{self.authority}/{self._route}/{pin}"

    def _connect(self) -> _DirectConnect:
        return _DirectConnect(
            self.address + PATH,
            proxy=None,
            compression=None,
            max_size=65535,
            max_queue=4,
            open_timeout=6,
            close_timeout=2,
        )

    async def _stream(self, ident: str) -> None:
        try:
            async with self._connect() as peer:
                await peer.send(f"accept {ident} {self._registration}")
                await self.serve_channel(peer)
        except (OSError, WebSocketException):
            # The phone can reconnect. Never retry an application request.
            pass

    async def _control(self) -> None:
        delay = 1
        while True:
            try:
                async with self._connect() as control:
                    await control.send(f"host {self._route} {self._registration}")
                    async with asyncio.timeout(6):
                        if await control.recv() != "ready":
                            raise OSError("Unexpected registration response")
                    self.relay_status = "online"
                    delay = 1
                    async for message in control:
                        if not isinstance(message, str) or not message.startswith(
                            "connect "
                        ):
                            break
                        ident = message[8:]
                        if not ID.fullmatch(ident):
                            break
                        if len(self._streams) < LIMIT:
                            task = asyncio.create_task(self._stream(ident))
                            self._streams.add(task)
                            task.add_done_callback(self._streams.discard)
                self.relay_status = "offline"
            except ssl.SSLCertVerificationError:
                self.relay_status = "certificate"
            except ConnectionClosed as exc:
                self.relay_status = (
                    "rejected" if exc.rcvd and exc.rcvd.code == 1008 else "offline"
                )
            except (OSError, WebSocketException):
                self.relay_status = "offline"
            await asyncio.sleep(delay)
            delay = min(30, delay * 2)

    @asynccontextmanager
    async def listen(self) -> AsyncIterator[None]:
        control = asyncio.create_task(self._control())
        try:
            yield
        finally:
            control.cancel()
            await asyncio.gather(control, return_exceptions=True)
            for task in self._streams:
                task.cancel()
            await asyncio.gather(*self._streams, return_exceptions=True)
            self.relay_status = "offline"
