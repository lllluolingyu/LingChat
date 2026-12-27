"""Private, owner-only service settings. Never copy the shell environment."""

from __future__ import annotations

import os
import socket
import stat
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from lingcore.config import AgentProfile
from lingcore.home.config import validate_scheduled_commands
from pydantic import BaseModel, ConfigDict, Field

from lingchat.devices import mobile_origin


class ServiceError(Exception):
    """A safe, actionable message for the local operator."""


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    profile: Path
    directory: Path
    workspace: Path | None = None
    port: int = Field(default=8000, ge=1, le=65535)
    mobile_relay: str | None = None
    relay_key_file: Path | None = None
    mobile_wifi: str | None = None
    mobile_origin: str | None = None
    lark_config: Path | None = None
    telegram_config: Path | None = None

    def validate_launch(self, files: Files) -> AgentProfile:
        for path in (
            self.directory,
            self.profile,
            self.relay_key_file,
            self.workspace,
            self.lark_config,
            self.telegram_config,
        ):
            if path is not None and not path.is_absolute():
                raise ServiceError("Service paths must be absolute.")
        if not self.directory.is_dir():
            raise ServiceError("The configured working directory is missing.")
        profile = AgentProfile.load(self.profile)
        if profile.home is None:
            raise ServiceError("Choose a profile with Home enabled.")
        validate_scheduled_commands(profile)
        workspace = self.workspace or profile.workspace_path(self.directory)
        if any(
            files.root.resolve().is_relative_to(w.resolve())
            for w in (workspace, profile.workspace_path(self.directory))
        ):
            raise ServiceError(
                "Keep the service directory outside the agent workspace."
            )
        if (
            sum(
                m is not None
                for m in (self.mobile_relay, self.mobile_origin, self.mobile_wifi)
            )
            > 1
        ):
            raise ServiceError("Select only one mobile transport.")
        if (self.mobile_relay is None) != (self.relay_key_file is None):
            raise ServiceError("Provide both --mobile-relay and --relay-key-file.")
        if self.mobile_relay is not None and self.relay_key_file is not None:
            from lingchat.relay_client import RelayClient

            RelayClient(self.mobile_relay, self.relay_key_file, workspace)
        if self.mobile_wifi is not None:
            from lingchat.wifi import Wifi

            Wifi(self.mobile_wifi)
        if self.mobile_origin is not None:
            mobile_origin(self.mobile_origin)
        for path in (self.lark_config, self.telegram_config):
            if path is not None and not path.is_file():
                raise ServiceError("Missing chat channel configuration file.")
        return profile

    def app_options(self) -> dict[str, Any]:
        return {
            "host_home": True,
            "workspace": str(self.workspace) if self.workspace else None,
            "mobile_origin": self.mobile_origin,
            "mobile_wifi": self.mobile_wifi,
            "mobile_relay": self.mobile_relay,
            "relay_key_file": self.relay_key_file,
            "lark_config": str(self.lark_config) if self.lark_config else None,
            "telegram_config": str(self.telegram_config)
            if self.telegram_config
            else None,
        }


def private_dir(path: Path, *, create: bool = False) -> None:
    if create:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = path.lstat()
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise ServiceError(
            "Service state needs a private directory owned by this user (0700)."
        )


def checked(path: Path) -> Path:
    info = path.lstat()
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise ServiceError("Expected a regular file owned by this user (0600).")
    return path


def atomic(path: Path, data: bytes) -> None:
    if os.path.lexists(path):
        checked(path)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(data)
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


@dataclass(frozen=True)
class Files:
    root: Path

    @classmethod
    def current(cls) -> Files:
        return cls(Path.home() / ".local/state/lingchat/service")

    @property
    def config(self) -> Path:
        return self.root / "home.json"

    @property
    def log(self) -> Path:
        return self.root / "service.log"

    @property
    def attempts(self) -> Path:
        return self.root / "starts.json"

    @property
    def control(self) -> Path:
        path = self.root / "control.sock"
        if len(os.fsencode(path)) <= 103:
            return path
        # BSD AF_UNIX paths are short. Keep the fallback inside a private directory.
        import hashlib

        short = Path("/tmp") / f"lingchat-{os.getuid()}"
        private_dir(short, create=True)
        return short / (
            hashlib.sha256(os.fsencode(self.root)).hexdigest()[:24] + ".sock"
        )

    def load(self) -> Settings:
        private_dir(self.root)
        return Settings.model_validate_json(checked(self.config).read_bytes())


def request(files: Files, action: str, timeout: float = 4) -> dict[str, Any]:
    """Connect only to the local management socket. No HTTP service control."""
    import json

    private_dir(files.root)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(timeout)
        client.connect(str(files.control))
        client.sendall(action.encode("ascii") + b"\n")
        with client.makefile("rb") as stream:
            data = json.loads(stream.readline(16384))
        if not isinstance(data, dict):
            raise ServiceError("Invalid response from the Home service.")
        return data


def command() -> list[str]:
    # Do not resolve the virtualenv symlink. Isolated mode ignores PYTHONPATH,
    # the working directory and user site packages on service startup.
    return [sys.executable, "-I", "-m", "lingchat.service.runner"]
