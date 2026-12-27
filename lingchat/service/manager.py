"""Serialized installation and lifecycle operations for one Home per user."""

from __future__ import annotations

import os
import socket
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from lingcore.home.status import service_state

from lingchat.service.files import (
    Files,
    ServiceError,
    Settings,
    atomic,
    checked,
    command,
    private_dir,
    request,
)
from lingchat.service.native import Native


@contextmanager
def exclusive(files: Files) -> Iterator[None]:
    import fcntl

    private_dir(files.root, create=True)
    fd = os.open(
        files.root / "manage.lock", os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600
    )
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ServiceError("Another service operation is in progress.") from None
        yield
    finally:
        os.close(fd)


class Manager:
    def __init__(self, files: Files, native: Native):
        self.files, self.native = files, native

    def install(self, settings: Settings, *, start: bool) -> None:
        files, native = self.files, self.native
        settings.validate_launch(files)
        # A standalone source checkout may not be importable under -I.
        test = subprocess.run(
            [*command()[:2], "-c", "import lingchat.service.runner"],
            capture_output=True,
            timeout=20,
        )
        if test.returncode:
            raise ServiceError(
                "Install LingChat in this Python environment before registering the service."
            )
        definition = native.definition()
        exists = native.installed()
        if (
            exists
            and files.load() == settings
            and native.path.read_bytes() == definition
        ):
            if start:
                self.start()
            return
        if native.job().loaded:
            raise ServiceError(
                "Stop the current service before replacing its settings."
            )
        if start:
            self._preflight(settings)
        native.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        old_config = (
            checked(files.config).read_bytes() if files.config.exists() else None
        )
        old_unit = native.path.read_bytes() if exists else None
        atomic(files.config, settings.model_dump_json(indent=2).encode())
        try:
            atomic(native.path, definition)
            native.reload()
        except Exception:
            for path, old in ((files.config, old_config), (native.path, old_unit)):
                if old is None:
                    path.unlink(missing_ok=True)
                else:
                    atomic(path, old)
            raise
        if start:
            self.start()

    def _preflight(self, settings: Settings) -> None:
        profile = settings.validate_launch(self.files)
        if service_state(getattr(profile, "_source_dir", None)) == "running":
            raise ServiceError(
                "Another process owns Home. Stop it before starting the managed service."
            )
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                s.bind(("127.0.0.1", settings.port))
            except OSError:
                raise ServiceError(
                    "The desktop listener port is unavailable."
                ) from None

    def start(self) -> None:
        if not self.native.installed():
            raise ServiceError("Install the service first.")
        job = self.native.job()
        if not job.pid:
            self._preflight(self.files.load())
            self.files.attempts.unlink(missing_ok=True)
            self.native.start()
        elif self.native.autostart() == "disabled":
            self.native.enable()
        deadline = time.monotonic() + 30
        settling = time.monotonic() + 5
        while True:
            try:
                response = request(self.files, "status")
            except (OSError, ValueError):
                pass
            else:
                if (
                    response.get("pid")
                    and response["pid"] == self.native.job().pid
                    and response.get("server") == "running"
                ):
                    # A new relay connection and the first scheduler scan can
                    # lag behind the HTTP listener by a couple of seconds.
                    pending = (
                        response.get("relay") == "connecting"
                        or response.get("scheduler") == "waiting"
                    )
                    if not pending or time.monotonic() >= settling:
                        return
            if time.monotonic() >= deadline:
                raise ServiceError(
                    "Startup was not confirmed. Check lingchat service logs and status."
                )
            time.sleep(0.25)

    def stop(
        self, *, restart: bool = False, force: bool = False, wait: float = 30
    ) -> None:
        if not self.native.installed():
            raise ServiceError("No managed Home service is installed.")
        if restart:
            self.files.load().validate_launch(self.files)
        job = self.native.job()
        if job.pid and not force:
            deadline = time.monotonic() + wait
            while True:
                try:
                    report = request(self.files, "prepare", timeout=2)
                    if report.get("pid") != job.pid:
                        raise ServiceError(
                            "Home changed during shutdown. Check service status and retry."
                        )
                    if report.get("ready") is True:
                        break
                except (OSError, ValueError):
                    if not self.native.job().pid:
                        break
                if time.monotonic() >= deadline:
                    raise ServiceError(
                        "Home is busy or unresponsive. Wait for active work to finish or explicitly use --force."
                    )
                time.sleep(0.3)
        self.native.stop(disable=not restart)
        deadline = time.monotonic() + 80
        while True:
            # bootout can return before the previous process has finished
            # draining, releasing the scheduler lock and closing the listener.
            if job.pid:
                try:
                    os.kill(job.pid, 0)
                except ProcessLookupError:
                    break
            elif not self.native.job().loaded:
                break
            if time.monotonic() >= deadline:
                raise ServiceError(
                    "Shutdown is still pending. Check service status before starting another instance."
                )
            time.sleep(0.25)
        if restart:
            self.start()

    def uninstall(self, *, force: bool, wait: float) -> None:
        self.stop(force=force, wait=wait)
        self.native.path.unlink()
        self.native.reload()
        self.files.config.unlink(missing_ok=True)
        self.files.attempts.unlink(missing_ok=True)

    def status(self) -> dict[str, Any]:
        info: dict[str, Any] = {
            "manager": self.native.manager,
            "status": "not installed",
            "server": "offline",
        }
        if not self.native.installed():
            return info
        info["autostart"] = self.native.autostart()
        job = self.native.job()
        if not job.pid:
            return {**info, "status": job.state}
        try:
            report = request(self.files, "status")
            if report.get("pid") == job.pid and report.get("server") == "running":
                return {**info, **report}
        except (OSError, ValueError):
            pass
        return {**info, "pid": job.pid, "status": "unresponsive", "server": "unknown"}
