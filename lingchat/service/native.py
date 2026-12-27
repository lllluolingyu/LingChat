"""User-session service managers. Run the recorded Python directly without a shell."""

from __future__ import annotations

import os
import plistlib
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from lingchat.service.files import ServiceError, checked, command

LABEL = "com.lingchat.home"
UNIT = "lingchat-home.service"
MARKER = "# Managed by lingchat service"


def launch_agent(argv: list[str]) -> bytes:
    return plistlib.dumps(
        {
            "Label": LABEL,
            "ProgramArguments": argv,
            "RunAtLoad": True,
            "KeepAlive": {"SuccessfulExit": False},
            "ThrottleInterval": 15,
            "ExitTimeOut": 75,
            "Umask": 0o077,
            "StandardOutPath": "/dev/null",
            "StandardErrorPath": "/dev/null",
        }
    )


def systemd_unit(argv: list[str]) -> bytes:
    def literal(part: str) -> str:
        if any(ord(c) < 32 or ord(c) == 127 for c in part):
            raise ServiceError("Invalid character in service command.")
        return (
            '"'
            + part.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
            + '"'
        )

    # A colon prefix disables systemd's $VARIABLE substitution.
    exe = " ".join(map(literal, argv))
    return f"""{MARKER}
[Unit]
Description=LingChat Home
StartLimitIntervalSec=120
StartLimitBurst=5

[Service]
Type=exec
ExecStart=:{exe}
UMask=0077
Restart=on-failure
RestartSec=15
TimeoutStopSec=75
StandardOutput=null
StandardError=null

[Install]
WantedBy=default.target
""".encode()


@dataclass(frozen=True)
class Job:
    loaded: bool = False
    pid: int | None = None
    state: str = "stopped"


@dataclass(frozen=True)
class Native:
    mac: bool
    path: Path

    @classmethod
    def current(cls) -> Native:
        if sys.platform == "darwin":
            return cls(True, Path.home() / "Library/LaunchAgents" / (LABEL + ".plist"))
        if sys.platform == "linux":
            root = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
            if not root.is_absolute():
                raise ServiceError("XDG_CONFIG_HOME must be absolute.")
            return cls(False, root / "systemd/user" / UNIT)
        raise ServiceError("Home service management requires macOS or Linux.")

    @property
    def manager(self) -> str:
        return "launchd" if self.mac else "systemd"

    @property
    def domain(self) -> str:
        return f"gui/{os.getuid()}"

    @property
    def target(self) -> str:
        return f"{self.domain}/{LABEL}"

    def definition(self) -> bytes:
        return (launch_agent if self.mac else systemd_unit)(command())

    def installed(self) -> bool:
        if not os.path.lexists(self.path):
            return False
        contents = checked(self.path).read_bytes()
        if self.mac:
            try:
                spec = plistlib.loads(contents)
                valid = (
                    isinstance(spec, dict)
                    and spec.get("Label") == LABEL
                    and spec.get("ProgramArguments", [])[1:] == command()[1:]
                )
            except (ValueError, TypeError, plistlib.InvalidFileException):
                valid = False
        else:
            valid = contents.startswith((MARKER + "\n").encode())
        if not valid:
            raise ServiceError(
                "Refusing to modify a service definition not managed by LingChat."
            )
        return True

    def _run(self, *args: str, query: bool = False) -> subprocess.CompletedProcess[str]:
        binary = (
            ["/bin/launchctl"] if self.mac else ["systemctl", "--user", "--no-pager"]
        )
        try:
            p = subprocess.run(
                [*binary, *args],
                text=True,
                capture_output=True,
                timeout=85,
                env={**os.environ, "LC_ALL": "C"},
            )
        except (subprocess.TimeoutExpired, OSError):
            raise ServiceError(
                f"Cannot run {self.manager}. Check your user login session."
            ) from None
        if p.returncode and not query:
            raise ServiceError(
                f"{self.manager} {args[0]} failed (exit {p.returncode}). Check the user service manager and service logs."
            )
        return p

    def job(self) -> Job:
        if self.mac:
            p = self._run("print", self.target, query=True)
            if p.returncode:
                if "Could not find service" in p.stderr or p.returncode == 113:
                    return Job()
                raise ServiceError(
                    "Cannot inspect launchd. Sign in to the macOS desktop as the service owner."
                )
            match = re.search(r"^\s*path = (.+)$", p.stdout, re.M)
            if not match or Path(match[1]).resolve() != self.path.resolve():
                raise ServiceError("A different launchd job already uses this label.")
            process = re.search(r"^\s*pid = (\d+)$", p.stdout, re.M)
            return Job(
                True,
                int(process[1]) if process else None,
                "running" if process else "waiting",
            )
        p = self._run(
            "show",
            UNIT,
            "--property=LoadState,ActiveState,FragmentPath,MainPID",
            query=True,
        )
        data = dict(line.split("=", 1) for line in p.stdout.splitlines() if "=" in line)
        if data.get("LoadState") == "not-found":
            return Job()
        if p.returncode or data.get("LoadState") != "loaded":
            raise ServiceError(
                "Cannot inspect the systemd user unit. Check the user session and unit file."
            )
        if Path(data["FragmentPath"]).resolve() != self.path.resolve():
            raise ServiceError("A different systemd unit already uses this name.")
        pid = int(data["MainPID"]) or None
        return Job(
            data["ActiveState"] in ("active", "activating", "deactivating"),
            pid,
            data["ActiveState"],
        )

    def reload(self) -> None:
        if not self.mac:
            self._run("daemon-reload")

    def autostart(self) -> str:
        if self.mac:
            result = self._run("print-disabled", self.domain, query=True)
            if result.returncode:
                return "unknown"
            # A RunAtLoad plist is enabled by default. The domain may
            # explicitly override this one label across logins.
            match = re.search(
                rf'^\s*"?{re.escape(LABEL)}"?\s*=>\s*(\w+)\s*$',
                result.stdout,
                re.M,
            )
            if not match or match[1] in ("enabled", "false"):
                return "enabled"
            return "disabled" if match[1] in ("disabled", "true") else "unknown"
        state = self._run("is-enabled", UNIT, query=True).stdout.strip()
        if state == "enabled":
            return "enabled"
        if state in ("disabled", "masked", "enabled-runtime", "linked"):
            return "disabled"
        return "unknown"

    def enable(self) -> None:
        self._run("enable", self.target if self.mac else UNIT)

    def start(self) -> None:
        if self.mac:
            self.enable()
            if self.job().loaded:
                self._run("kickstart", self.target)
            else:
                self._run("bootstrap", self.domain, str(self.path))
        else:
            self._run("reset-failed", UNIT, query=True)
            self._run("enable", "--now", UNIT)

    def stop(self, *, disable: bool) -> None:
        if self.mac:
            if self.job().loaded:
                self._run("bootout", self.target)
            if disable:
                self._run("disable", self.target)
        else:
            if disable:
                self._run("disable", "--now", UNIT)
            else:
                self._run("stop", UNIT)
