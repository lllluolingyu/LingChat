"""``python -m lingchat -p <profile>`` — serve a LingCore agent over the browser.

Composition root for the web frontend: parse args, build the FastAPI app for
the chosen profile, and launch uvicorn. Binds to 127.0.0.1 by default — the
agent can run shell commands, so exposing this port is remote code execution.
Profiles can contain approved commands with LingCore's Bubblewrap or OCI shell
sandbox, but that OS boundary never replaces LingChat's network boundary.
"""

from __future__ import annotations

import argparse
import sys
from contextlib import ExitStack
from pathlib import Path

import uvicorn
from fastapi import FastAPI
from lingcore.config import AgentProfile
from lingcore.errors import ConfigError, LingCoreError

from lingchat.server import create_app, shell_runner_label

_LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "::1")


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="lingchat",
        description="Serve a LingCore agent over a browser chat UI.",
        epilog="For a managed Home service, run lingchat service --help.",
    )
    # No default profile: serving an agent is serving whatever that agent can
    # do (a coding profile can run shell commands), so the operator names the
    # profile explicitly instead of inheriting a shell-enabled one silently.
    parser.add_argument(
        "--profile",
        "-p",
        required=True,
        help="Path to an agent profile YAML or its directory (e.g. a LingCore "
        "checkout's profiles/daily). Required: the profile decides what the "
        "served agent can do, including shell access.",
    )
    parser.add_argument(
        "--workspace",
        "-w",
        default=None,
        help="Override the profile's workspace directory.",
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Host to bind (default 127.0.0.1, loopback only). A non-loopback "
        "host is refused unless --allow-remote is also given.",
    )
    parser.add_argument(
        "--allow-remote",
        action="store_true",
        help="Explicitly allow binding to a non-loopback host. Anyone who can "
        "reach the port and token gets everything the agent can do — for a "
        "shell-enabled profile that is remote code execution. Put TLS and "
        "network controls in front. A configured shell sandbox contains "
        "approved commands but does not replace this network boundary.",
    )
    parser.add_argument(
        "--port", type=int, default=8000, help="Port to bind (default 8000)."
    )
    parser.add_argument(
        "--home",
        action="store_true",
        help="Host this profile's scheduler and local CLI socket in LingChat",
    )
    parser.add_argument("--lark-config", help="Lark channel configuration for --home")
    parser.add_argument(
        "--telegram-config", help="Telegram polling configuration for --home"
    )
    mobile = parser.add_mutually_exclusive_group()
    mobile.add_argument(
        "--mobile-origin",
        metavar="HTTPS_ORIGIN",
        help="Enable device pairing behind a trusted private HTTPS proxy (loopback listener only).",
    )
    mobile.add_argument(
        "--mobile-wifi",
        metavar="PRIVATE_IP[:PORT]",
        help="Pair over encrypted local Wi-Fi or Tailscale on a private IPv4 address (default port 8765).",
    )
    mobile.add_argument(
        "--mobile-relay",
        metavar="WSS_ORIGIN",
        help="Connect outbound to your LingChat relay (wss://host[:port]).",
    )
    parser.add_argument(
        "--relay-key-file",
        type=Path,
        metavar="FILE",
        help="Private host registration key generated with lingchat-relay --init-key.",
    )
    args = parser.parse_args(argv)
    if (args.mobile_relay is None) != (args.relay_key_file is None):
        parser.error("--mobile-relay and --relay-key-file must be used together")
    if (args.lark_config or args.telegram_config) and not args.home:
        parser.error("channel configuration requires --home")
    return args


def main(argv: list[str] | None = None) -> int:
    raw = sys.argv[1:] if argv is None else argv
    if raw[:1] == ["service"]:
        from lingchat.service.cli import main as manage

        return manage(raw[1:])
    args = _parse_args(raw)
    if (
        args.mobile_origin is not None
        or args.mobile_wifi is not None
        or args.mobile_relay is not None
    ) and args.host not in _LOOPBACK_HOSTS:
        print(
            "error: mobile pairing requires a loopback desktop listener",
            file=sys.stderr,
        )
        return 2
    if args.host not in _LOOPBACK_HOSTS and not args.allow_remote:
        # Refuse (don't just warn) before any state is touched: exposing the
        # port exposes the agent, and that must be an explicit operator choice.
        print(
            f"error: refusing to bind non-loopback host {args.host!r}: this "
            "exposes the agent to the network (remote code execution for a "
            "shell-enabled profile). Re-run with --allow-remote only if the "
            "network path is secured.",
            file=sys.stderr,
        )
        return 2
    try:
        with ExitStack() as stack:
            source: str | AgentProfile = args.profile
            service = None
            if args.home:
                source = AgentProfile.load(args.profile)
                if getattr(source, "home", None) is None:
                    raise ConfigError("--home requires a home-enabled profile")
                from lingcore.home.service import reserve_home

                service = stack.enter_context(
                    reserve_home(
                        source, lark=args.lark_config, telegram=args.telegram_config
                    )
                )
            app = create_app(
                source,
                workspace=args.workspace,
                home_service=service,
                mobile_origin=args.mobile_origin,
                mobile_wifi=args.mobile_wifi,
                mobile_relay=args.mobile_relay,
                relay_key_file=args.relay_key_file,
            )
            _announce(app, args)
            uvicorn.run(
                app,
                host=args.host,
                port=args.port,
                ws_max_size=64 * 1024 * 1024,
                access_log=False,
                log_level="warning",
            )
    except LingCoreError as exc:
        print(f"error: failed to start LingChat: {exc}", file=sys.stderr)
        return 2
    return 0


def _announce(app: FastAPI, args: argparse.Namespace) -> None:
    profile = app.state.profile
    if "run_shell" not in profile.tools:
        print("Shell execution: disabled (run_shell is not enabled).")
    else:
        runner = shell_runner_label(profile.tool_options)
        suffix = " — no OS boundary" if runner == "host (unsandboxed)" else ""
        print(f"Shell execution: {runner}{suffix}.")
    if args.host not in _LOOPBACK_HOSTS:
        print(
            f"WARNING: binding to {args.host} exposes an agent that can run shell "
            "commands — this is remote code execution. A shell sandbox does not "
            "replace TLS, authentication, and network access controls.",
        )
    # RFC 3986 requires brackets around an IPv6 literal in a URL. Uvicorn takes
    # the raw ``::1`` host, but the browser-facing form is ``[::1]``.
    url_host = (
        f"[{args.host}]"
        if ":" in args.host and not args.host.startswith("[")
        else args.host
    )
    url = f"http://{url_host}:{args.port}/"
    url += app.state.browser_access.launch_fragment()
    print(f"LingChat: open {url}")
    if args.mobile_origin or args.mobile_relay or args.mobile_wifi:
        print(
            "  Paired phones can use every profile served at this mobile address. "
            "Review access in Devices before switching profiles."
        )
    if args.mobile_origin:
        print(
            "  Pair a phone from Devices in the local browser. Keep the mobile HTTPS proxy private."
        )
    if args.mobile_relay:
        print(
            "  Connecting to the mobile relay. Open Devices on this computer for status and pairing."
        )
    if args.mobile_wifi:
        print(
            "  Encrypted private network. Open Devices → Pair a phone on this computer."
        )
    print(
        "  Keep the launch link private."
        if sys.stdout.isatty()
        else "  This private link works once within five minutes."
    )


if __name__ == "__main__":
    raise SystemExit(main())
