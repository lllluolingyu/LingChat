"""Executable resolution and Linux process-group ownership."""

from __future__ import annotations

import asyncio
import os
import re
import shutil
import signal
from pathlib import Path

from lingcore.cli_environment import cli_environment


def resolve_executable(name: str, workspace: str | Path) -> str:
    root = Path(workspace).resolve()
    # Resolve relative PATH entries as the child would, not relative to the GUI.
    for directory in os.get_exec_path():
        folder = Path(directory or ".")
        candidate = (folder if folder.is_absolute() else root / folder) / name
        if not candidate.is_file() or not os.access(candidate, os.X_OK):
            continue
        resolved = candidate.resolve()
        if candidate.absolute().is_relative_to(root) or resolved.is_relative_to(root):
            raise ValueError(
                f"refusing {name} executable inside workspace: {candidate}"
            )
        return str(resolved)
    raise FileNotFoundError(f"{name} is not installed on PATH")


def kill_group(pid: int, sig: int = signal.SIGTERM) -> None:
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass


async def close_process(proc: asyncio.subprocess.Process) -> None:
    kill_group(proc.pid)
    try:
        await asyncio.wait_for(proc.wait(), 2)
    except TimeoutError:
        kill_group(proc.pid, signal.SIGKILL)
        await proc.wait()
    finally:
        # Descendants may outlive a CLI that has already exited.
        kill_group(proc.pid, signal.SIGKILL)


async def probe(
    name: str,
    args: list[str],
    workspace: Path,
    *,
    executable: str | None = None,
    timeout: float = 10,
) -> tuple[bool, str]:
    """Retain a bounded version prefix. Never display or buffer login output."""
    version = args in (["--version"], ["-v"])
    try:
        exe = executable or resolve_executable(name, workspace)
        proc = await asyncio.create_subprocess_exec(
            exe,
            *args,
            env=cli_environment(name),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE if version else asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            prefix = bytearray()
            async with asyncio.timeout(timeout):
                if proc.stdout:
                    while data := await proc.stdout.read(8192):
                        prefix.extend(data[: 512 - len(prefix)])
                code = await proc.wait()
            if code:
                return False, "Check the CLI installation and login locally."
            if not version:
                return True, "Signed in"
            match = re.match(
                rb"(?i)^(?:(?:codex(?:-cli)?|claude(?: code)?|agy|antigravity(?: cli)?) +)?v?"
                rb"([0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5})(?=\s|$|[-+])",
                prefix.strip(),
            )
            return True, match[1].decode("ascii") if match else "Version unavailable"
        finally:
            await close_process(proc)
    except TimeoutError:
        return False, "CLI check timed out."
    except (OSError, ValueError):
        return False, "Check the CLI installation and PATH outside the workspace."


def has_bwrap() -> bool:
    return shutil.which("bwrap") is not None
