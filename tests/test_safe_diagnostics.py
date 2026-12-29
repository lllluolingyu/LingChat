from __future__ import annotations

import sys
from pathlib import Path

import pytest

from agentgui.backends._errors import cli_failure, public_error
from agentgui.backends._procs import probe
from agentgui.diagnostics import live_models


async def test_probe_bounds_output_and_keeps_login_status_local(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    script = tmp_path / "codex"
    script.write_text(
        f"#!{sys.executable}\n"
        "import os,sys\n"
        "assert 'LINGCHAT_PRIVATE_MARKER' not in os.environ\n"
        "assert os.environ['CODEX_HOME'] == 'login'\n"
        "print('codex-cli 0.172.0' if '--version' in sys.argv else 'PRIVATE user')\n"
        "print('PRIVATE' * 200000)\n"
        "print('PRIVATE' * 200000, file=sys.stderr)\n"
    )
    script.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setenv("CODEX_HOME", "login")
    monkeypatch.setenv("LINGCHAT_PRIVATE_MARKER", "private")
    workspace = tmp_path / "workspace"
    assert await probe("codex", ["--version"], workspace) == (True, "0.172.0")
    assert await probe("codex", ["login", "status"], workspace) == (True, "Signed in")
    script.write_text(f"#!{sys.executable}\nprint('PRIVATE')\nraise SystemExit(2)")
    ok, message = await probe("codex", ["--version"], workspace)
    assert not ok and "PRIVATE" not in message and str(tmp_path) not in message


async def test_discovery_and_rpc_errors_do_not_publish_native_body(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    detail = "Authentication required https://private.invalid/?token=PRIVATE"

    def unavailable(*args: object) -> None:
        raise RuntimeError(detail)

    monkeypatch.setattr("agentgui.diagnostics.resolve_executable", unavailable)
    entries, error = await live_models()
    assert not entries and error and "PRIVATE" not in error
    assert "PRIVATE" not in public_error(ValueError(detail))
    assert "ref " in public_error(ValueError(detail))
    for payload in (detail, {"message": detail}):
        text = public_error(cli_failure(payload))
        assert "Authentication required" in text and "PRIVATE" not in text
