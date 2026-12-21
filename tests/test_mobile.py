"""Pair the local owner browser and a separate HTTPS phone via actual ASGI routes."""

import json
from pathlib import Path

import pytest
from lingcore.config import AgentProfile, LLMCfg
from lingcore.errors import ConfigError
from lingcore.message import ToolCall
from lingcore.profiles import initialize_profile
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from lingchat.__main__ import main
from lingchat.devices import Devices, digest, mobile_origin
from lingchat.server import create_app
from tests.test_auth import FakeLLM, _drain_until, _write_profile

ORIGIN = "https://daily.example"
API = ORIGIN + "/api/mobile/v1"
WS = "wss://daily.example/api/mobile/v1/ws"
OWNER = {"X-LingChat-Token": "browser-only"}


@pytest.fixture(autouse=True)
def short_lived_grants(monkeypatch):
    # The test registry lives under tmp_path and is never served over a network.
    monkeypatch.setattr("lingchat.devices.DEVICE_SECONDS", 60)


def auth(value):
    return {"Authorization": "Bearer " + value}


def client(tmp_path: Path, profile=None, origin=ORIGIN, turns=None):
    app = create_app(
        profile or _write_profile(tmp_path, []),
        auth_token="browser-only",
        mobile_origin=origin,
        device_directory=tmp_path / "devices",
        llm_factory=lambda: FakeLLM(turns or [{"text": "hello"}]),
    )
    return TestClient(app, base_url="http://127.0.0.1:8000", client=("127.0.0.1", 1234))


def invite(c):
    response = c.post("/api/devices/invite", headers=OWNER)
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    inv = response.json()
    payload = json.loads(inv["payload"])
    assert payload["origin"] == ORIGIN and inv["qr"].startswith("data:image/png")
    assert "browser-only" not in inv["payload"]
    return inv["id"], auth(payload["ticket"])


def pair(c):
    ident, ticket = invite(c)
    claimed = c.post(API + "/claim", headers=ticket, json={"name": "iPhone"}).json()
    poll = auth(claimed["poll"])
    url = f"/api/devices/invite/{ident}/approve"
    assert c.post(API + "/exchange", headers=poll).json() == {"pending": True}
    assert c.post(url, headers=OWNER, json={"code": claimed["code"]}).status_code == 200
    assert c.post(url, headers=OWNER, json={"code": claimed["code"]}).status_code == 409
    result = c.post(API + "/exchange", headers=poll).json()
    assert c.post(API + "/exchange", headers=poll).status_code == 410
    return ident, auth(result["token"])


@pytest.mark.parametrize(
    "origin",
    [
        "http://example.org",
        "https://user@host",
        "https://host/path",
        "https://host?token=x",
        "https://example.org:0",
        "https://host#secret",
        "https://host:99999",
        "https://a b",
    ],
)
def test_bad_mobile_origin(origin):
    with pytest.raises(ConfigError):
        mobile_origin(origin)


def test_mobile_requires_loopback_even_with_allow_remote(capsys):
    result = main(
        [
            "-p",
            "unused",
            "--host",
            "0.0.0.0",
            "--allow-remote",
            "--mobile-origin",
            ORIGIN,
        ]
    )
    assert result == 2 and "loopback" in capsys.readouterr().err


def test_opt_in_and_separate_trust_boundaries(tmp_path):
    profile = _write_profile(tmp_path, [])
    with TestClient(create_app(profile)) as c:
        assert c.get("/api/devices").status_code == 404
        assert c.get(API + "/me").status_code == 404
    with pytest.raises(ValueError):
        create_app(profile, mobile_origin=ORIGIN, require_auth=False)
    with client(tmp_path) as c:
        assert c.get("/api/sessions", headers=OWNER).json()["devices_enabled"]
        assert c.post("/api/devices/invite?token=browser-only").status_code == 403
        assert c.get(ORIGIN + "/api/devices", headers=OWNER).status_code == 403
        assert c.get(API + "/me", headers=OWNER).status_code == 401
        ident, ticket = invite(c)
        assert (
            c.post(
                API.replace("https", "http") + "/claim",
                headers=ticket,
                json={"name": "Android"},
            ).status_code
            == 403
        )
        assert (
            c.post(
                API + "/claim",
                headers={**ticket, "Origin": "https://other.example"},
                json={"name": "Android"},
            ).status_code
            == 403
        )
        assert c.get(API + "/me", headers=ticket).status_code == 401
        claim = c.post(API + "/claim", headers=ticket, json={"name": "Android"}).json()
        assert (
            c.post(API + "/claim", headers=ticket, json={"name": "Android"}).status_code
            == 410
        )
        assert c.post(API + "/exchange", headers=ticket).status_code == 410
        pending = c.get("/api/devices", headers=OWNER).json()["pending"]
        assert pending["code"] == claim["code"] and pending["name"] == "Android"
        assert "poll" not in pending and "ticket" not in pending
        wrong = "000000" if claim["code"] != "000000" else "111111"
        assert (
            c.post(
                f"/api/devices/invite/{ident}/approve",
                headers=OWNER,
                json={"code": wrong},
            ).status_code
            == 409
        )
        assert (
            c.delete(f"/api/devices/invite/{ident}", headers=OWNER).status_code == 200
        )
        assert c.post(API + "/exchange", headers=auth(claim["poll"])).status_code == 410


def test_only_claimant_can_withdraw_a_phone_request(tmp_path):
    with client(tmp_path) as c:
        _, ticket = invite(c)
        claim = c.post(API + "/claim", headers=ticket, json={"name": "Android"}).json()
        poll = auth(claim["poll"])
        assert c.delete(API + "/claim", headers=ticket).status_code == 410
        assert c.delete(API + "/claim", headers=poll).status_code == 200
        assert c.get("/api/devices", headers=OWNER).json()["pending"] is None
        assert c.post(API + "/exchange", headers=poll).status_code == 410


def test_expiry_and_supersession(tmp_path, monkeypatch):
    with client(tmp_path) as c:
        a, first = invite(c)
        b, second = invite(c)
        assert c.delete(f"/api/devices/invite/{a}", headers=OWNER).status_code == 410
        assert (
            c.post(API + "/claim", headers=first, json={"name": "iPhone"}).status_code
            == 410
        )
        assert (
            c.post(API + "/claim", headers=second, json={"name": "iPhone"}).status_code
            == 200
        )
        monkeypatch.setattr("lingchat.devices.PAIR_SECONDS", -1)
        _, expired = invite(c)
        assert (
            c.post(API + "/claim", headers=expired, json={"name": "iPhone"}).status_code
            == 410
        )
    monkeypatch.setattr("lingchat.devices.PAIR_SECONDS", 120)
    monkeypatch.setattr("lingchat.devices.DEVICE_SECONDS", -1)
    with client(tmp_path) as c:
        _, phone = pair(c)
        assert c.get(API + "/me", headers=phone).status_code == 401


def test_restart_and_revocation(tmp_path):
    with client(tmp_path) as c:
        ident, phone = pair(c)
        assert c.get(API + "/me", headers=phone).json()["id"] == ident
        assert c.get("/api/sessions", headers=phone).status_code == 401
        assert c.get("/api/devices", headers=phone).status_code == 403
        assert c.get(API + "/me?token=" + phone["Authorization"][7:]).status_code == 401
        assert c.get(API + "/sessions", headers=phone).status_code == 200
        assert c.get(API + "/today", headers=phone).status_code == 404
        for file in (tmp_path / "devices").iterdir():
            assert phone["Authorization"][7:].encode() not in file.read_bytes()
    changed = _write_profile(tmp_path, ["task_list"])
    with client(tmp_path, changed) as c:
        assert c.get(API + "/me", headers=phone).status_code == 401
    with client(tmp_path, origin="https://different.example") as c:
        assert (
            c.get(
                "https://different.example/api/mobile/v1/me", headers=phone
            ).status_code
            == 401
        )
    with client(tmp_path) as c:
        second, other = pair(c)
        assert second != ident
        with pytest.raises(WebSocketDisconnect):
            with c.websocket_connect(WS.replace("wss:", "ws:"), headers=phone):
                pass
        with c.websocket_connect(WS, headers=phone) as ws:
            sid = ws.receive_json()["session"]
            ws.send_json({"type": "user", "text": "Hello"})
            frames = _drain_until(ws, "turn_end")
            assert any(
                m.get("type") == "final" and m["text"] == "hello" for m in frames
            )
            ws.send_json({"type": "edit", "seq": 0, "text": "change"})
            assert ws.receive_json()["type"] == "error"
            assert (
                c.get(API + "/sessions", headers=phone).json()["sessions"][0]["id"]
                == sid
            )
            assert c.delete("/api/devices/" + ident, headers=OWNER).status_code == 200
            with pytest.raises(WebSocketDisconnect) as ended:
                ws.receive_json()
            assert ended.value.code == 4401
        assert c.get(API + "/me", headers=phone).status_code == 401
        assert c.get(API + "/me", headers=other).status_code == 200
        assert c.delete(API + "/me", headers=other).status_code == 200
        assert c.get(API + "/me", headers=other).status_code == 401


def legacy_path(state, origin, workspace, profile):
    scope = [
        origin,
        str(profile._source_dir),
        workspace,
        profile.model_dump(mode="json"),
    ]
    return state / f"devices-{digest(json.dumps(scope, sort_keys=True))}.sqlite3"


@pytest.mark.parametrize("revoked_on_websocket", [False, True])
def test_siwc_transport_upgrade_respects_revocation(
    tmp_path, monkeypatch, revoked_on_websocket
):
    previous = AgentProfile.load(_write_profile(tmp_path, []))
    previous.llm = LLMCfg(backend="openai-siwc", model="first")
    current = previous.model_copy(deep=True)
    current.llm.transport = "websocket"
    with monkeypatch.context() as patch:
        patch.setattr("lingchat.devices._registry_path", legacy_path)
        with client(tmp_path, previous) as c:
            _, phone = pair(c)
        if revoked_on_websocket:
            with client(tmp_path, current) as c:
                ident, _ = pair(c)
                assert (
                    c.delete("/api/devices/" + ident, headers=OWNER).status_code == 200
                )

    for config in (current, previous):
        with client(tmp_path, config) as c:
            expected = 401 if revoked_on_websocket else 200
            assert c.get(API + "/me", headers=phone).status_code == expected


def test_upgrade_preserves_only_current_pairing_across_model_changes(
    tmp_path, monkeypatch
):
    profile = AgentProfile.load(_write_profile(tmp_path, []))
    profile.llm = LLMCfg(backend="openai-siwc", model="first")
    current = profile.model_copy(deep=True)
    current.llm.transport = "websocket"

    # Before the upgrade each transport had its own independently approved phone.
    with monkeypatch.context() as patch:
        patch.setattr("lingchat.devices._registry_path", legacy_path)
        with client(tmp_path, profile) as c:
            _, old = pair(c)
        with client(tmp_path, current) as c:
            ident, phone = pair(c)
            original = c.get(API + "/me", headers=phone).json()

    with client(tmp_path, current) as c:
        assert c.get(API + "/me", headers=phone).json() == original
        assert c.get(API + "/me", headers=old).status_code == 401

    changed = current.model_copy(deep=True)
    changed.llm = LLMCfg(
        backend="openai-siwc",
        model="second",
        transport="websocket",
        send_session_id=True,
        sampling={"reasoning": {"effort": "xhigh"}},
    )
    for config in (changed, profile):
        with client(tmp_path, config) as c:
            assert c.get(API + "/me", headers=phone).json() == original
            assert c.get(API + "/me", headers=old).status_code == 401
    with client(tmp_path, changed) as c:
        assert c.delete("/api/devices/" + ident, headers=OWNER).status_code == 200
    for config in (profile, current):
        with client(tmp_path, config) as c:
            assert c.get(API + "/me", headers=phone).status_code == 401
            assert c.get(API + "/me", headers=old).status_code == 401


def test_pairing_keeps_profile_workspace_provider_and_permissions_separate(tmp_path):
    profile = AgentProfile.load(_write_profile(tmp_path, []))
    profile.llm = LLMCfg(backend="openai-siwc", model="first")
    state = tmp_path / "devices"
    registry = Devices(ORIGIN, profile, state).path
    for field, value in (
        ("name", "different"),
        ("workspace", str(tmp_path / "elsewhere")),
        ("_source_dir", tmp_path / "other-profile"),
        ("tool_options", {"run_shell": {"require_confirmation": False}}),
        ("llm", LLMCfg(backend="openai-siwc", model="first", siwc_account="other")),
        ("llm", LLMCfg(backend="openai-responses", model="first")),
    ):
        changed = profile.model_copy(deep=True)
        setattr(changed, field, value)
        assert Devices(ORIGIN, changed, state).path != registry

    profile.llm = LLMCfg(model="first", base_url="https://one.example/v1")
    registry = Devices(ORIGIN, profile, state).path
    profile.llm.base_url = "https://two.example/v1"
    assert Devices(ORIGIN, profile, state).path != registry


def test_pairing_scope_index_stays_private(tmp_path):
    profile = AgentProfile.load(_write_profile(tmp_path, []))
    state = tmp_path / "devices"
    index = state / "device-scopes.sqlite3"
    state.mkdir(mode=0o700)
    index.symlink_to(tmp_path / "outside")
    with pytest.raises(ConfigError, match="symlink"):
        Devices(ORIGIN, profile, state)
    assert not (tmp_path / "outside").exists()


def test_daily_mobile_inbox_and_agenda(tmp_path, monkeypatch):
    root = initialize_profile("daily", destination=tmp_path / "daily")
    monkeypatch.delenv("DEEPSEEK_API_KEY", raising=False)
    with client(tmp_path, root) as c:
        _, phone = pair(c)
        assert c.get(API + "/me", headers=phone).json()["today"]
        page = c.get(API + "/today", headers=phone)
        assert page.status_code == 200, page.text
        assert "timezone" in page.json() and "tasks" in page.json()
        assert c.get(API + "/inbox", headers=phone).json()["notifications"] == []
        assert (
            c.post(API + "/inbox", headers=phone, json={"action": "clear"}).status_code
            == 403
        )
        assert not c.get(API + "/sessions", headers=phone).json()["sessions"]


def test_mobile_resume_and_review_reminder(tmp_path):
    root = initialize_profile("daily", destination=tmp_path / "daily")
    call = ToolCall(
        id="test",
        name="schedule",
        arguments={"action": "once", "after_minutes": 10, "message": "Water plants"},
    )
    turns = [{"text": "Hello"}, {"tool_calls": [call]}, {"text": "Saved"}]
    with client(tmp_path, root, turns=turns) as c:
        _, phone = pair(c)
        with c.websocket_connect(WS, headers=phone) as ws:
            sid = ws.receive_json()["session"]
            ws.send_json({"type": "user", "text": "Hi"})
            frames = _drain_until(ws, "turn_end")
            assert any(m["type"] == "final" and m["text"] == "Hello" for m in frames)
        with c.websocket_connect(WS + "?session=" + sid, headers=phone) as ws:
            hello = ws.receive_json()
            assert hello["session"] == sid
            assert [m["text"] for m in hello["history"]["messages"]] == ["Hi", "Hello"]
            ws.send_json({"type": "user", "text": "Remind me to water plants"})
            while True:
                frame = ws.receive_json()
                assert frame["type"] not in {"error", "turn_end"}, frame
                if frame["type"] == "confirm":
                    break
            assert "Water plants" in frame["command"]
            response = {"type": "confirm_response", "approved": True}
            ws.send_json(response)
            assert ws.receive_json()["type"] == "error"
            response["id"] = frame["id"]
            ws.send_json({**response, "scope": "session"})
            assert ws.receive_json()["type"] == "error"
        with c.websocket_connect(WS + "?session=" + sid, headers=phone) as ws:
            restored = ws.receive_json()
            assert restored["approvals"] == [frame]
            ws.send_json({**response, "scope": "once"})
            frames = _drain_until(ws, "turn_end")
            assert any(m["type"] == "tool_result" and m["ok"] for m in frames)
            assert any(m["type"] == "final" and m["text"] == "Saved" for m in frames)
