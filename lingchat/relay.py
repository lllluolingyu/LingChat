"""Standalone LingChat mobile relay. Python 3.11+ and websockets only.

Run behind a TLS reverse proxy on the same machine. The host registers an
opaque route on an outbound control socket. For each phone session it dials
back on a second socket. No request supplies an upstream URL or port.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import re
import secrets
import signal
import stat
from contextlib import asynccontextmanager
from http import HTTPStatus
from pathlib import Path
from typing import AsyncIterator

from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Request, Response

PATH = "/relay/v1"
ID = re.compile(r"[a-zA-Z0-9_-]{43}")
LIMIT = 16
MAX_CONNECTIONS = 128
# An iPhone can stop answering pings while iOS suspends it. Allow the
# five-minute mobile grace period plus one heartbeat for its return.
PHONE_PONG_TIMEOUT = 5 * 60 + 20
PROXY_KEEPALIVE = 45


def read_key(path: Path) -> str:
    with path.open("rb") as f:
        info = os.fstat(f.fileno())
        if not stat.S_ISREG(info.st_mode) or (
            os.name == "posix" and info.st_mode & 0o077
        ):
            raise ValueError("Relay key must be a private regular file (mode 0600)")
        data = f.read(64)
    if len(data) >= 64 or not re.fullmatch(rb"[a-zA-Z0-9_-]{43}(?:\r?\n)?", data):
        raise ValueError("Invalid relay key file. Generate it with --init-key")
    return data.strip().decode("ascii")


def init_key(path: Path) -> None:
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as out:
        out.write(secrets.token_urlsafe(32) + "\n")


async def _copy(source: ServerConnection, target: ServerConnection) -> None:
    async for data in source:
        if not isinstance(data, bytes):
            return
        await target.send(data)


async def _keep_proxy_open(phone: ServerConnection) -> None:
    # websockets pauses its ping loop until the outstanding pong arrives.
    # Unsolicited pongs keep the proxy's 75 s read deadline alive without
    # adding pending ping waiters or sending any application payload.
    while True:
        await asyncio.sleep(PROXY_KEEPALIVE)
        await phone.pong()


async def _bridge(phone: ServerConnection, host: ServerConnection) -> None:
    # Restrict the longer deadline to a phone with an accepted host stream.
    # Host/control sockets and pending joins keep their normal short limits.
    phone.ping_timeout = PHONE_PONG_TIMEOUT
    tasks = [
        asyncio.create_task(_copy(phone, host)),
        asyncio.create_task(_copy(host, phone)),
        asyncio.create_task(_keep_proxy_open(phone)),
    ]
    try:
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.gather(phone.close(), host.close())


class Relay:
    """One process owns the route table. All mutations run on one event loop."""

    def __init__(self, key: str):
        if not ID.fullmatch(key):
            raise ValueError("Invalid relay key")
        self._key = key
        self.hosts: dict[str, ServerConnection] = {}
        self.waiting: dict[
            str, tuple[ServerConnection, asyncio.Future[ServerConnection]]
        ] = {}
        self._counts: dict[str, int] = {}
        self._connections = 0

    def check(self, ws: ServerConnection, request: Request) -> Response | None:
        if request.path == "/healthz":
            return ws.respond(HTTPStatus.OK, "ok\n")
        if request.path != PATH:
            return ws.respond(HTTPStatus.NOT_FOUND, "Not found\n")
        if self._connections >= MAX_CONNECTIONS:
            return ws.respond(HTTPStatus.SERVICE_UNAVAILABLE, "Busy\n")
        return None

    async def handle(self, ws: ServerConnection) -> None:
        if self._connections >= MAX_CONNECTIONS:
            await ws.close(1013)
            return
        self._connections += 1
        try:
            async with asyncio.timeout(5):
                intro = await ws.recv()
            if not isinstance(intro, str) or len(intro) > 100:
                await ws.close(1008)
                return
            role, _, rest = intro.partition(" ")
            ident, _, key = rest.partition(" ")
            if not ID.fullmatch(ident):
                await ws.close(1008)
                return
            if role == "join" and rest == ident:
                await self._join(ws, ident)
            elif role in ("host", "accept") and secrets.compare_digest(
                self._key.encode(), key.encode()
            ):
                if role == "host":
                    await self._register(ws, ident)
                else:
                    offer = self.waiting.pop(ident, None)
                    if not offer or offer[1].done():
                        await ws.close(1008)
                        return
                    offer[1].set_result(ws)
                    await ws.wait_closed()
            else:
                await ws.close(1008)
        except (ConnectionClosed, TimeoutError):
            await ws.close(1008)
        finally:
            self._connections -= 1

    async def _register(self, host: ServerConnection, route: str) -> None:
        if route in self.hosts:
            await host.close(1008)
            return
        self.hosts[route] = host
        try:
            await host.send("ready")
            # Only WebSocket ping/pong traffic is expected from here on.
            await host.recv()
            await host.close(1008)
        finally:
            del self.hosts[route]
            for owner, future in tuple(self.waiting.values()):
                if owner is host and not future.done():
                    future.set_exception(TimeoutError())

    async def _join(self, phone: ServerConnection, route: str) -> None:
        host = self.hosts.get(route)
        if host is None or self._counts.get(route, 0) >= LIMIT:
            await phone.close(1013)
            return
        self._counts[route] = self._counts.get(route, 0) + 1
        ident = secrets.token_urlsafe(32)
        connected: asyncio.Future[ServerConnection] = (
            asyncio.get_running_loop().create_future()
        )
        self.waiting[ident] = host, connected
        try:
            async with asyncio.timeout(8):
                await host.send("connect " + ident)
                peer = await connected
            await _bridge(phone, peer)
        finally:
            self.waiting.pop(ident, None)
            if (
                connected.done()
                and not connected.cancelled()
                and connected.exception() is None
            ):
                await connected.result().close()
            self._counts[route] -= 1
            if not self._counts[route]:
                del self._counts[route]

    @asynccontextmanager
    async def listen(self, port: int) -> AsyncIterator[Server]:
        async with serve(
            self.handle,
            "127.0.0.1",
            port,
            process_request=self.check,
            max_size=65535,
            max_queue=4,
            compression=None,
            server_header=None,
            open_timeout=5,
            close_timeout=2,
            ping_interval=20,
            ping_timeout=20,
        ) as server:
            yield server


async def run(key: str, port: int) -> None:
    stop = asyncio.Event()
    if os.name == "posix":
        asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, stop.set)
    async with Relay(key).listen(port):
        print(f"LingChat relay listening on 127.0.0.1:{port}", flush=True)
        await stop.wait()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="lingchat-relay",
        description="Run a loopback-only LingChat relay behind a public WSS reverse proxy.",
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--init-key",
        type=Path,
        metavar="FILE",
        help="Create a private key file and exit. Never overwrites a file.",
    )
    mode.add_argument(
        "--key-file",
        type=Path,
        metavar="FILE",
        help="Shared host registration key file",
    )
    parser.add_argument("--port", type=int, default=8787)
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error("Port must be between 1 and 65535")
    try:
        if args.init_key is not None:
            init_key(args.init_key)
        else:
            asyncio.run(run(read_key(args.key_file), args.port))
    except (OSError, ValueError) as exc:
        parser.error(str(exc))
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
