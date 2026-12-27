"""Local commands for the user-owned LingChat Home process."""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import webbrowser
from collections import deque
from pathlib import Path
from typing import Any

from lingcore.errors import LingCoreError

from lingchat.service.files import (
    Files,
    ServiceError,
    Settings,
    checked,
    private_dir,
    request,
)
from lingchat.service.manager import Manager, exclusive
from lingchat.service.native import Native


def _path(value: str) -> Path:
    return Path(value).expanduser().absolute()


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(
        prog="lingchat service",
        description="Manage one Home service for the current desktop user.",
    )
    sub = root.add_subparsers(dest="action", required=True)
    install = sub.add_parser(
        "install", help="Install and start a loopback-only Home service"
    )
    install.add_argument("-p", "--profile", type=_path, required=True)
    install.add_argument("-w", "--workspace", type=_path)
    install.add_argument("--port", type=int, default=8000)
    install.add_argument("--lark-config", type=_path)
    install.add_argument("--telegram-config", type=_path)
    mobile = install.add_mutually_exclusive_group()
    mobile.add_argument("--mobile-relay")
    mobile.add_argument("--mobile-origin")
    mobile.add_argument("--mobile-wifi")
    install.add_argument("--relay-key-file", type=_path)
    install.add_argument(
        "--no-start",
        action="store_true",
        help="Stage the definition without starting it now",
    )
    sub.add_parser("start", help="Start Home and enable it at login")
    for action, summary in (
        ("stop", "Stop and disable at login"),
        ("restart", "Restart when conversations finish"),
        ("uninstall", "Remove the service, preserving user data and logs"),
    ):
        cmd = sub.add_parser(action, help=summary)
        cmd.add_argument(
            "--wait",
            type=int,
            default=30,
            metavar="SECONDS",
            help="Wait for active turns before stopping (default 30)",
        )
        cmd.add_argument(
            "--force",
            action="store_true",
            help="Request shutdown even if turns or approvals are pending",
        )
    status = sub.add_parser("status", help="Show live service and scheduler health")
    status.add_argument("--json", action="store_true")
    logs = sub.add_parser("logs", help="Show recent service events")
    logs.add_argument("-n", "--lines", type=int, default=50)
    sub.add_parser(
        "open", help="Open the local browser through a short-lived sign-in link"
    )
    return root


def display(info: dict[str, Any]) -> None:
    print(f"LingChat Home    {info['status']}   ({info['manager']})")
    for key, label in (
        ("server", "Server"),
        ("autostart", "Start at login"),
        ("pid", "Process"),
        ("uptime_seconds", "Uptime (seconds)"),
        ("scheduler", "Scheduler"),
        ("last_scan", "Last scan (UTC)"),
        ("relay", "Mobile relay"),
        ("database", "Home database"),
        ("sessions", "Session database"),
        ("model", "Default model setup"),
        ("active_turns", "Active turns"),
        ("active_deliveries", "Active deliveries"),
        ("pending_notifications", "Pending notifications"),
        ("pending_after_failure", "After delivery failure"),
        ("paused_deliveries", "Paused deliveries"),
    ):
        if key in info:
            print(f"  {label:<24} {info[key] if info[key] is not None else 'unknown'}")


def run(args: argparse.Namespace, manager: Manager) -> int:
    files = manager.files
    action = args.action
    if action == "status":
        info = manager.status()
        if args.json:
            print(json.dumps(info))
        else:
            display(info)
        return (
            0
            if info["status"] == "healthy"
            else 1
            if info["status"] == "degraded"
            else 3
        )
    if action == "open":
        settings = files.load()
        link = request(files, "open").get("link", "")
        if not re.fullmatch(
            rf"http://127\.0\.0\.1:{settings.port}/_open/[A-Za-z0-9_-]{{43}}", link
        ) or not webbrowser.open(link):
            raise ServiceError(
                "Could not open the local browser. Check service status."
            )
        return 0
    if action == "logs":
        if not 1 <= args.lines <= 5000:
            raise ServiceError("Choose 1 to 5000 log lines.")
        private_dir(files.root)
        lines: deque[str] = deque(maxlen=args.lines)
        for suffix in (".3", ".2", ".1", ""):
            path = files.log.with_name(files.log.name + suffix)
            if path.exists():
                with checked(path).open(encoding="utf-8") as f:
                    lines.extend(f)
        sys.stdout.writelines(lines)
        return 0

    with exclusive(files):
        if action == "install":
            settings = Settings(
                directory=Path.cwd(),
                **{k: v for k, v in vars(args).items() if k in Settings.model_fields},
            )
            manager.install(settings, start=not args.no_start)
            if args.no_start:
                print(
                    "Installed the Home service. Run lingchat service start to launch it."
                )
                return 0
        elif action == "start":
            manager.start()
        else:
            if not 0 <= args.wait <= 3600:
                raise ServiceError("Choose a wait between 0 and 3600 seconds.")
            if action == "uninstall":
                manager.uninstall(force=args.force, wait=args.wait)
                print(
                    "Removed the service. Profile, history, pairing and logs retained."
                )
                return 0
            manager.stop(restart=action == "restart", force=args.force, wait=args.wait)
            if action == "stop":
                print("Stopped Home and disabled startup at login.")
                return 0
        display(manager.status())
        print("Run lingchat service open to open the local browser.")
    return 0


def main(argv: list[str]) -> int:
    args = parser().parse_args(argv)
    previous = os.umask(0o077)
    try:
        return run(args, Manager(Files.current(), Native.current()))
    except ServiceError as exc:
        print(f"Service error: {exc}", file=sys.stderr)
    except (LingCoreError, ValueError):
        print(
            "Check the Home profile, mobile settings and protected key file. Run lingcore doctor for details.",
            file=sys.stderr,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        print(
            f"Service operation failed ({type(exc).__name__}). Check installation, permissions and status.",
            file=sys.stderr,
        )
    finally:
        os.umask(previous)
    return 2
