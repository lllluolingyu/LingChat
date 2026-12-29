"""Operational checks contain no chat content or administrative capabilities."""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest
from lingcore.config import AgentProfile
from lingcore.home.service import reserve_home
from lingcore.home.state import context, database
from lingcore.profiles import initialize_profile
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from lingchat.health import Health
from lingchat.server import create_app
from tests.test_auth import _write_profile
from tests.test_mobile import API, OWNER, client, pair

HEALTH = "/api/home/health"
PATH = API + "/health"


def test_owner_and_phone_share_a_minimal_read_only_report(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = initialize_profile("daily", destination=tmp_path / "daily")
    profile = AgentProfile.load(root)
    monkeypatch.setattr(
        "lingchat.health.check_model",
        Mock(return_value=SimpleNamespace(status="ready")),
    )
    with database(context(profile)) as db:
        db.execute("INSERT INTO checkpoint VALUES ('cursor',?)", (str(time.time()),))
        db.execute(
            "INSERT INTO outbox VALUES('private-id','local','notice','private-body',0,NULL)"
        )
    with reserve_home(profile), client(tmp_path, profile) as c:
        assert c.get(HEALTH).status_code == 401
        assert c.get(PATH, headers=OWNER).status_code == 401
        _, phone = pair(c)
        assert c.get(HEALTH, headers=phone).status_code == 401
        info = c.get(API + "/me", headers=phone).json()
        assert info["health"] is True
        assert c.get("/api/sessions", headers=OWNER).json()["home_enabled"] is True
        for url, headers in [(HEALTH, OWNER), (PATH, phone)]:
            response = c.get(url, headers=headers)
            assert response.status_code == 200
            assert response.headers["cache-control"] == "no-store"
            assert "private" not in response.text and str(root) not in response.text
            assert "browser-only" not in response.text and "local" not in response.text
            data = response.json()
            if url == PATH:
                assert data.pop("profile_id") == info["profile_id"]
            assert data["status"] == "healthy" and data["scheduler"] == "healthy"
            assert data["pending_notifications"] == 1
            assert data["database"] == data["sessions"] == "readable"
            assert data["model"] == "ready" and data["relay"] == "disabled"
            assert data["active_turns"] == data["active_deliveries"] == 0
            assert c.post(url, headers=headers).status_code in {403, 405}
        assert c.delete(API + "/me", headers=phone).status_code == 200
        assert c.get(PATH, headers=phone).status_code == 401


def test_health_is_hidden_without_authenticated_home(tmp_path: Path) -> None:
    with client(tmp_path, _write_profile(tmp_path, [])) as c:
        _, phone = pair(c)
        assert c.get(API + "/me", headers=phone).json()["health"] is False
        assert c.get(HEALTH, headers=OWNER).status_code == 404
        assert c.get(PATH, headers=phone).status_code == 404
        assert "home_enabled" not in c.get("/api/sessions", headers=OWNER).json()
    root = initialize_profile("daily", destination=tmp_path / "daily")
    with TestClient(create_app(root, require_auth=False)) as c:
        assert c.get(HEALTH).status_code == 404


def test_host_gate_stops_new_work_only_when_all_channels_are_idle(
    tmp_path: Path,
) -> None:
    root = initialize_profile("daily", destination=tmp_path / "daily")
    app = create_app(root, host_home=True, auth_token="browser-only")
    with TestClient(app) as c:
        health = app.state.health
        activity = health.activity
        with activity.admit() as admitted:
            assert admitted
            assert c.get(HEALTH, headers=OWNER).json()["active_turns"] == 1
            assert not health.prepare_stop()
        with activity.admit(delivery=True) as admitted:
            assert admitted
            assert c.get(HEALTH, headers=OWNER).json()["active_deliveries"] == 1
            assert not health.prepare_stop()
        assert health.prepare_stop() and health.paused()
        with activity.admit() as admitted:
            assert not admitted
        with pytest.raises(WebSocketDisconnect) as raised:
            with c.websocket_connect(
                "/ws", headers={"X-LingChat-Token": "browser-only"}
            ) as ws:
                ws.receive_json()
        assert raised.value.code == 1012
        assert c.get(HEALTH, headers=OWNER).status_code == 200


async def test_probe_deduplicates_work_but_not_live_turns_or_relay_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    profile = AgentProfile.load(
        initialize_profile("daily", destination=tmp_path / "daily")
    )
    check = Mock(
        return_value={
            "database": "readable",
            "sessions": "readable",
            "scheduler": "healthy",
            "model": "ready",
        }
    )
    monkeypatch.setattr("lingchat.health._checks", check)
    channel: Any = SimpleNamespace(relay_status="connecting")
    turn: Any = SimpleNamespace(in_operation=True)
    health = Health(profile, None, channel, {"s": turn, "deleting": None})
    results = await asyncio.gather(*(health.report() for _ in range(8)))
    assert all(r["active_turns"] == 1 and r["status"] == "degraded" for r in results)
    assert not health.prepare_stop() and not health.paused()
    turn.in_operation = False
    channel.relay_status = "online"
    result = await health.report()
    assert result["active_turns"] == 0 and result["status"] == "healthy"
    check.assert_called_once()
    assert health.prepare_stop()
    health._paused_until = time.monotonic() - 1
    assert not health.paused()


@pytest.mark.parametrize("fault", ["model", "paused", "retry", "storage", "home"])
async def test_faults_are_independent_and_redacted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    profile = AgentProfile.load(
        initialize_profile("daily", destination=tmp_path / "daily")
    )
    info = {
        "scheduler": "healthy",
        "database": "readable",
        "service": "running",
        "pending_after_failure": int(fault == "retry"),
        "paused_deliveries": int(fault == "paused"),
        "never_return": "sensitive",
    }
    home = Mock(return_value=info)
    if fault == "home":
        home.side_effect = RuntimeError("sensitive")
    monkeypatch.setattr("lingchat.health.owner_health", home)
    monkeypatch.setattr(
        "lingchat.health.check_model",
        Mock(
            return_value=SimpleNamespace(
                status="missing_key" if fault == "model" else "ready", hint="sensitive"
            )
        ),
    )
    store = Mock()
    store.check_readable.return_value = fault != "storage"
    result = await Health(profile, store, None, {}).report()
    assert result["status"] == "degraded"
    assert (result["database"] == "unavailable") == (fault == "home")
    assert (result["sessions"] == "unavailable") == (fault == "storage")
    assert (result["model"] == "missing_key") == (fault == "model")
    assert "sensitive" not in json.dumps(result)
