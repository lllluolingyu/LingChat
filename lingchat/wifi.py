"""Private IPv4 listener for encrypted mobile traffic."""

from __future__ import annotations

import ipaddress
import re
import sqlite3
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from lingcore.errors import ConfigError
from websockets.asyncio.server import ServerConnection, serve
from websockets.typing import Origin

from lingchat.encrypted import EncryptedMobile
from lingchat.mobile import API

_NETWORKS = tuple(
    ipaddress.ip_network(n)
    for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10")
)


def _private(ip: str) -> bool:
    addr = ipaddress.IPv4Address(ip)
    return any(addr in n for n in _NETWORKS)


class Wifi(EncryptedMobile):
    invite_type = "lingchat-pair-wifi-v1"

    def __init__(self, address: str):
        super().__init__()
        host, sep, port = address.partition(":")
        try:
            if sep and not re.fullmatch("[1-9][0-9]{3,4}", port):
                raise ValueError
            self.port = int(port) if sep else 8765
            if not _private(host) or not 1024 <= self.port <= 65535:
                raise ValueError
        except ValueError as exc:
            raise ConfigError(
                "--mobile-wifi needs a private IPv4 or Tailscale address and optional port 1024–65535"
            ) from exc
        self.host = host
        self.address = f"{host}:{self.port}"
        self.label = "Private network · " + self.address

    def _pin_address(self, db: sqlite3.Connection, pin: str) -> str:
        return f"lingchat-wifi://{self.address}/{pin}"

    @asynccontextmanager
    async def listen(self) -> AsyncIterator[None]:
        async with serve(
            self._handle,
            self.host,
            self.port,
            compression=None,
            origins=[
                None,
                Origin("http://" + self.address),
                Origin("ws://" + self.address),
            ],
            max_size=65535,
            open_timeout=5,
            close_timeout=2,
        ):
            yield

    async def _handle(self, ws: ServerConnection) -> None:
        if (
            not ws.request
            or ws.request.path != API + "/wifi"
            or ws.request.headers.get("Host") != self.address
            or not _private(ws.remote_address[0])
        ):
            await ws.close(1008)
            return
        await self.serve_channel(ws)
