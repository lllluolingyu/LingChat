"""Home management never invokes a real user service manager in this suite."""

from __future__ import annotations

import json
import os
import plistlib
import shutil
import socket
import subprocess
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import pytest
from lingcore.home.service import reserve_home
from lingcore.profiles import initialize_profile
from starlette.testclient import TestClient

from lingchat.__main__ import main
from lingchat.server import create_app
from lingchat.service.browser import BrowserLink
from lingchat.service.files import (
    Files,
    ServiceError,
    Settings,
    atomic,
    checked,
    command,
    private_dir,
)
from lingchat.service.manager import Manager, exclusive
from lingchat.service.native import LABEL, UNIT, Job, Native, launch_agent, systemd_unit
from lingchat.service.runner import allow_start, event_log
from tests.test_auth import _write_profile


def setup(tmp_path: Path) -> tuple[Files, Settings]:
    daily = initialize_profile("daily", destination=tmp_path / "daily")
    files = Files(tmp_path / "state")
    private_dir(files.root, create=True)
    return files, Settings(directory=tmp_path, profile=daily)


def test_units_call_isolated_interpreter_without_profile_or_credentials() -> None:
    args = ['/a b/50%/$USER/one"two\\three', *command()[1:]]
    plist = plistlib.loads(launch_agent(args))
    assert plist["ProgramArguments"] == args
    assert plist["Label"] == LABEL and plist["RunAtLoad"]
    assert plist["KeepAlive"] == {"SuccessfulExit": False}
    assert plist["Umask"] == 0o077 and plist["ThrottleInterval"] >= 10
    assert "EnvironmentVariables" not in plist
    unit = systemd_unit(args).decode()
    assert (
        r'ExecStart=:"/a b/50%%/$USER/one\"two\\three" "-I" "-m" "lingchat.service.runner"'
        in unit
    )
    assert "Restart=on-failure" in unit and "StartLimitBurst=5" in unit
    assert "WantedBy=default.target" in unit and "UMask=0077" in unit
    with pytest.raises(ServiceError):
        systemd_unit(["/bad\nExecStart=bad"])


@pytest.mark.skipif(
    shutil.which("systemd-analyze") is None, reason="Linux systemd tools"
)
def test_systemd_accepts_the_unit_without_loading_it(tmp_path: Path) -> None:
    executable = tmp_path / "python $literal 100%"
    executable.symlink_to(command()[0])
    unit = tmp_path / UNIT
    unit.write_bytes(systemd_unit([str(executable), *command()[1:]]))
    subprocess.run(
        ["systemd-analyze", "verify", "--man=no", str(unit)],
        check=True,
        timeout=15,
    )


def test_configuration_stays_private_and_resists_link_substitution(
    tmp_path: Path,
) -> None:
    files, settings = setup(tmp_path)
    atomic(files.config, settings.model_dump_json().encode())
    assert files.load() == settings
    assert files.config.stat().st_mode & 0o777 == 0o600
    files.config.chmod(0o644)
    with pytest.raises(ServiceError):
        files.load()
    files.config.unlink()
    target = tmp_path / "private"
    atomic(target, b"untouched")
    files.config.symlink_to(target)
    with pytest.raises(ServiceError):
        atomic(files.config, b"write")
    assert target.read_bytes() == b"untouched"
    with pytest.raises(ServiceError):
        checked(files.config)
    files.root.chmod(0o755)
    with pytest.raises(ServiceError):
        private_dir(files.root)


def test_exclusive_operator_lock_is_released_even_after_error(tmp_path: Path) -> None:
    files = Files(tmp_path / "state")
    with (
        pytest.raises(ServiceError, match="in progress"),
        exclusive(files),
        exclusive(files),
    ):
        pytest.fail("concurrent management")
    with exclusive(files):
        assert files.root.is_dir()


def test_settings_are_restricted_to_one_home_and_transport(tmp_path: Path) -> None:
    files, settings = setup(tmp_path)
    for changes, detail in [
        ({"profile": _write_profile(tmp_path, [])}, "Home enabled"),
        ({"workspace": tmp_path}, "agent workspace"),
        ({"mobile_relay": "wss://example.org"}, "relay-key-file"),
        (
            {"mobile_wifi": "10.0.0.2", "mobile_origin": "https://example.org"},
            "one mobile",
        ),
        ({"workspace": Path("relative")}, "absolute"),
    ]:
        with pytest.raises(ServiceError, match=detail):
            settings.model_copy(update=changes).validate_launch(files)
    assert settings.app_options()["host_home"]


@pytest.mark.parametrize("mac", [True, False])
def test_preflight_rejects_duplicate_owners_and_occupied_ports(
    tmp_path: Path, mac: bool
) -> None:
    files, settings = setup(tmp_path)
    manager = Manager(files, Native(mac, tmp_path / "unit"))
    with reserve_home(settings.validate_launch(files)):
        with pytest.raises(ServiceError, match="owns Home"):
            manager._preflight(settings)
    with socket.socket() as taken:
        taken.bind(("127.0.0.1", 0))
        taken.listen()
        with pytest.raises(ServiceError, match="listener port"):
            manager._preflight(
                settings.model_copy(update={"port": taken.getsockname()[1]})
            )


@pytest.mark.parametrize("mac", [True, False])
def test_stage_reinstall_and_uninstall_preserve_profile_and_log(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mac: bool
) -> None:
    files, settings = setup(tmp_path)
    native = Native(mac, tmp_path / "units/home")
    manager = Manager(files, native)
    operations = Mock()
    monkeypatch.setattr(Native, "_run", operations)
    monkeypatch.setattr(Native, "job", lambda self: Job())
    monkeypatch.setattr(
        "lingchat.service.manager.subprocess.run", Mock(return_value=Mock(returncode=0))
    )
    monkeypatch.setenv("PRIVATE_KEY", "never-copy-me")
    manager.install(settings, start=False)
    assert native.installed() and files.load() == settings
    assert not any(
        call.args[0] in ("bootstrap", "enable") for call in operations.call_args_list
    )
    for path in (files.config, native.path):
        assert "never-copy-me" not in path.read_text()
        assert checked(path).is_file()
    before = native.path.stat().st_ino
    manager.install(settings, start=False)
    assert native.path.stat().st_ino == before
    atomic(files.log, b"log retained")
    manager.uninstall(force=False, wait=0)
    assert not files.config.exists() and not native.path.exists()
    assert files.log.read_bytes() == b"log retained" and settings.profile.exists()


def test_install_rolls_back_a_failed_reload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    files, settings = setup(tmp_path)
    native = Native(False, tmp_path / UNIT)
    manager = Manager(files, native)
    monkeypatch.setattr(Native, "job", lambda self: Job())
    monkeypatch.setattr(Native, "reload", Mock(side_effect=ServiceError("failed")))
    monkeypatch.setattr(
        "lingchat.service.manager.subprocess.run", Mock(return_value=Mock(returncode=0))
    )
    with pytest.raises(ServiceError, match="failed"):
        manager.install(settings, start=False)
    assert not native.path.exists() and not files.config.exists()


@pytest.mark.parametrize("mac", [True, False])
def test_never_adopt_an_unrelated_service(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mac: bool
) -> None:
    native = Native(mac, tmp_path / "unit")
    atomic(native.path, b"a foreign unit")
    with pytest.raises(ServiceError, match="Refusing"):
        native.installed()
    response = (
        "path = /other\npid = 42" if mac else "LoadState=loaded\nFragmentPath=/other"
    )
    monkeypatch.setattr(
        Native,
        "_run",
        Mock(return_value=subprocess.CompletedProcess([], 0, response, "")),
    )
    with pytest.raises(ServiceError, match="different"):
        native.job()


@pytest.mark.parametrize("mac", [True, False])
def test_native_control_targets_only_the_user_service(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mac: bool
) -> None:
    native = Native(mac, tmp_path / "unit")
    status = (
        f"\tpath = {native.path}\n\tpid = 47\n"
        if mac
        else f"LoadState=loaded\nFragmentPath={native.path}\nMainPID=47\nActiveState=active\n"
    )
    process = Mock(return_value=subprocess.CompletedProcess([], 0, status, ""))
    monkeypatch.setattr(subprocess, "run", process)
    assert native.job() == Job(True, 47, "running" if mac else "active")
    native.stop(disable=True)
    native.start()
    commands = [c.args[0] for c in process.call_args_list]
    if mac:
        assert all(
            cmd[0] == "/bin/launchctl" and cmd[-1] == native.target for cmd in commands
        )
        assert [cmd[1] for cmd in commands] == [
            "print",
            "print",
            "bootout",
            "disable",
            "enable",
            "print",
            "kickstart",
        ]
    else:
        assert all(cmd[:3] == ["systemctl", "--user", "--no-pager"] for cmd in commands)
        assert ["disable", "--now", UNIT] in [cmd[3:] for cmd in commands]
        assert ["enable", "--now", UNIT] in [cmd[3:] for cmd in commands]


def test_status_and_restart_require_the_same_idle_process(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    files, settings = setup(tmp_path)
    native = Native(True, tmp_path / "unit")
    manager = Manager(files, native)
    native_stop = Mock()
    monkeypatch.setattr(Native, "stop", native_stop)
    monkeypatch.setattr(Native, "autostart", lambda self: "enabled")
    monkeypatch.setattr(Native, "job", lambda self: Job(True, 777, "running"))
    assert manager.status()["status"] == "not installed"
    atomic(files.config, settings.model_dump_json().encode())
    atomic(native.path, native.definition())
    rpc = Mock(
        return_value={
            "pid": 123,
            "server": "running",
            "status": "healthy",
            "ready": True,
        }
    )
    monkeypatch.setattr("lingchat.service.manager.request", rpc)
    assert manager.status()["status"] == "unresponsive"
    with pytest.raises(ServiceError, match="changed"):
        manager.stop(wait=0)
    rpc.return_value = {
        "pid": 777,
        "server": "running",
        "status": "healthy",
        "ready": False,
    }
    assert manager.status()["status"] == "healthy"
    with pytest.raises(ServiceError, match="busy"):
        manager.stop(restart=True, wait=0)
    assert not native_stop.called
    rpc.return_value["ready"] = True
    start = Mock()
    monkeypatch.setattr(manager, "start", start)
    monkeypatch.setattr(os, "kill", Mock(side_effect=ProcessLookupError))
    manager.stop(restart=True, wait=0)
    native_stop.assert_called_once_with(disable=False)
    start.assert_called_once_with()


@pytest.mark.parametrize(
    "mac, output, expected",
    [
        (True, '"com.lingchat.home" => enabled', "enabled"),
        (True, '"com.lingchat.home" => disabled', "disabled"),
        (True, '"com.lingchat.home-other" => disabled', "enabled"),
        (False, "enabled\n", "enabled"),
        (False, "disabled\n", "disabled"),
        (False, "", "unknown"),
    ],
)
def test_persistent_startup_setting(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    mac: bool,
    output: str,
    expected: str,
) -> None:
    native = Native(mac, tmp_path / "unit")
    monkeypatch.setattr(
        Native,
        "_run",
        Mock(return_value=subprocess.CompletedProcess([], 0, output, "")),
    )
    assert native.autostart() == expected


def test_start_reenables_login_and_allows_initial_relay_connection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    files, _ = setup(tmp_path)
    native = Native(True, tmp_path / "unit")
    atomic(native.path, native.definition())
    monkeypatch.setattr(Native, "job", lambda self: Job(True, 777, "running"))
    monkeypatch.setattr(Native, "autostart", lambda self: "disabled")
    enable = Mock()
    monkeypatch.setattr(Native, "enable", enable)
    rpc = Mock(
        side_effect=[
            {"pid": 777, "server": "running", "relay": state}
            for state in ("connecting", "online")
        ]
    )
    monkeypatch.setattr("lingchat.service.manager.request", rpc)
    monkeypatch.setattr("lingchat.service.manager.time.sleep", Mock())
    Manager(files, native).start()
    enable.assert_called_once_with()
    assert rpc.call_count == 2


def test_rotated_logs_and_bounded_launch_retries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path))
    files = Files.current()
    private_dir(files.root, create=True)
    assert all(allow_start(files, 10 + i) for i in range(5))
    assert not allow_start(files, 100)
    assert allow_start(files, 130)
    previous = os.umask(0o077)
    try:
        log = event_log(files)
        log.info("First")
        handler: Any = log.handlers[0]
        handler.doRollover()
        log.info("Next")
        handler.close()
    finally:
        os.umask(previous)
    assert main(["service", "logs", "-n", "2"]) == 0
    assert [line.split()[-1] for line in capsys.readouterr().out.splitlines()] == [
        "First",
        "Next",
    ]
    assert main(["service", "status", "--json"]) == 3
    assert json.loads(capsys.readouterr().out)["status"] == "not installed"


def test_browser_entry_expires_is_single_use_and_only_accepts_loopback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    link = BrowserLink(8000)
    app = create_app(
        _write_profile(tmp_path, []), auth_token="private", browser_link=link
    )
    url = link.issue()
    assert "private" not in url
    with TestClient(app, client=("127.0.0.1", 123), follow_redirects=False) as client:
        assert client.get(url, headers={"host": "outside.example"}).status_code == 404
        response = client.get(url)
        assert (
            response.status_code == 303
            and response.headers["location"] == "/#token=private"
        )
        assert response.headers["cache-control"] == "no-store"
        assert client.get(url).status_code == 404
        expired = link.issue()
        link._until = 0
        assert client.get(expired).status_code == 404
    with TestClient(app, client=("10.1.1.1", 123), follow_redirects=False) as client:
        assert client.get(link.issue()).status_code == 404
