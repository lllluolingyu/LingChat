"""Non-interactive Home host launched by the user's service manager."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import stat
import sys
import time
from contextlib import suppress
from logging.handlers import RotatingFileHandler
from typing import Any

import uvicorn
from lingcore.errors import ConfigError

from lingchat.health import Health
from lingchat.server import create_app
from lingchat.service.browser import BrowserLink
from lingchat.service.files import Files, ServiceError, atomic, checked, private_dir


def allow_start(files: Files, now: float) -> bool:
    """launchd throttles starts but has no burst limit. A clean exit pauses it."""
    recent: list[float] = []
    if files.attempts.exists():
        times = json.loads(checked(files.attempts).read_bytes())
        recent = [t for t in times if 0 <= now - t < 120]
    if len(recent) >= 5:
        return False
    atomic(files.attempts, json.dumps([*recent, now]).encode())
    return True


def event_log(files: Files) -> logging.Logger:
    # Record only our own lifecycle events. Never forward exception messages,
    # HTTP requests, third-party output, account identifiers or chat content.
    if os.path.lexists(files.log):
        checked(files.log)
    writer = RotatingFileHandler(
        files.log, maxBytes=256 * 1024, backupCount=3, encoding="utf-8"
    )
    formatter = logging.Formatter(
        "%(asctime)sZ %(message)s", datefmt="%Y-%m-%dT%H:%M:%S"
    )
    formatter.converter = time.gmtime
    writer.setFormatter(formatter)
    log = logging.Logger("lingchat.service", level=logging.INFO)
    log.addHandler(writer)
    return log


class Control:
    def __init__(self, health: Health, link: BrowserLink, log: logging.Logger) -> None:
        self.health, self.link, self.log = health, link, log

    async def answer(self, action: str) -> dict[str, Any]:
        if action == "status":
            return {"pid": os.getpid(), **await self.health.report()}
        if action == "prepare":
            return {
                "pid": os.getpid(),
                "ready": self.health.prepare_stop(),
                "active_turns": self.health.active,
                "active_deliveries": self.health.deliveries,
            }
        if action == "open":
            return {"link": self.link.issue()}
        return {"error": "unsupported"}

    async def client(
        self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
    ) -> None:
        try:
            async with asyncio.timeout(5):
                action = (await reader.readline()).decode("ascii").strip()
                data = await self.answer(action)
                writer.write(json.dumps(data).encode() + b"\n")
                await writer.drain()
        except (ValueError, OSError):
            pass
        finally:
            writer.close()
            with suppress(OSError):
                await writer.wait_closed()

    async def watch(self, stop: asyncio.Event) -> None:
        previous = None
        while not stop.is_set():
            data = await self.health.report()
            fields = (
                "status",
                "scheduler",
                "relay",
                "database",
                "sessions",
                "model",
                "pending_after_failure",
                "paused_deliveries",
            )
            current = tuple(data.get(k) for k in fields)
            if current != previous:
                self.log.info(
                    "Health %s", " ".join(f"{k}={v}" for k, v in zip(fields, current))
                )
                previous = current
            try:
                await asyncio.wait_for(
                    stop.wait(), timeout=5 if data["status"] != "healthy" else 30
                )
            except TimeoutError:
                pass


async def serve(files: Files, log: logging.Logger) -> int:
    settings = files.load()
    os.chdir(settings.directory)
    profile = settings.validate_launch(files)
    link = BrowserLink(settings.port)
    app = create_app(profile, browser_link=link, **settings.app_options())
    control = Control(app.state.health, link, log)
    server = uvicorn.Server(
        uvicorn.Config(
            app,
            host="127.0.0.1",
            port=settings.port,
            ws_max_size=64 * 1024 * 1024,
            proxy_headers=False,
            access_log=False,
            log_config=None,
            timeout_graceful_shutdown=45,
        )
    )

    # Uvicorn re-raises captured signals after draining its connections. Keep
    # control socket cleanup and the final service event inside this process.
    def stopping(signum: int, frame: object) -> None:
        server.should_exit = True

    signal.signal(signal.SIGTERM, stopping)
    signal.signal(signal.SIGINT, stopping)
    task = asyncio.create_task(server.serve())
    stop = asyncio.Event()
    try:
        while not server.started and not task.done():
            await asyncio.sleep(0.05)
        if not server.started:
            await task
            log.error(
                "Server startup failed. Check Home ownership and channel configuration."
            )
            return 1
        path = files.control
        if os.path.lexists(path) and not stat.S_ISSOCK(path.lstat().st_mode):
            raise ServiceError("Invalid control socket path.")
        listener = await asyncio.start_unix_server(control.client, path=path, limit=64)
        log.info("Started Home pid=%d port=%d", os.getpid(), settings.port)
        async with listener:
            monitor = asyncio.create_task(control.watch(stop))
            try:
                await task
            finally:
                stop.set()
                await monitor
        path.unlink(missing_ok=True)
        log.info("Stopped Home")
        return 0
    finally:
        if not task.done():
            server.should_exit = True
            await task


def main() -> int:
    os.umask(0o077)
    files = Files.current()
    private_dir(files.root)
    log = event_log(files)
    try:
        if sys.platform == "darwin" and not allow_start(files, time.time()):
            log.error(
                "Automatic starts paused after five attempts in two minutes. Run lingchat service start after fixing the problem."
            )
            return 0
        log.info("Starting Home")
        return asyncio.run(serve(files, log))
    except (ConfigError, ServiceError, ValueError):
        log.error(
            "Invalid Home configuration. Check the service settings and run lingcore doctor."
        )
    except SystemExit:
        log.error("Server startup failed. Check listener availability.")
    except Exception as exc:
        log.error("Service failed (%s)", type(exc).__name__)
    finally:
        for handler in log.handlers:
            handler.close()
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
