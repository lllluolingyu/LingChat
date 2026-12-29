"""Exercise model controls through a paired device, with offline providers."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from starlette.testclient import TestClient

from lingchat.server import create_app
from tests.agentgui_fakes.llm import FakeLLM
from tests.test_auth import _drain_until
from tests.test_mobile import API, ORIGIN, WS, client, pair


def host(root: Path) -> TestClient:
    app = create_app(
        root / "config.yaml",
        auth_token="browser-only",
        mobile_origin=ORIGIN,
        device_directory=root / "devices",
    )
    return TestClient(app, base_url="http://127.0.0.1:8000", client=("127.0.0.1", 1234))


def test_phone_selects_between_turns_and_resumes_the_saved_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "config.yaml").write_text("""
name: mobile
llm:
  select: quick
  options:
    quick:
      model: fast-chat
      api_key_env: TEST_CHAT_KEY
      base_url: https://private.example/v1
      effort: {select: low, options: [low, high]}
    large: {model: full-chat}
    offline: {model: unavailable, api_key_env: LINGCHAT_TEST_MISSING_KEY}
tools: []
""")
    (tmp_path / ".env").write_text("TEST_CHAT_KEY=private-test-value")
    monkeypatch.delenv("LINGCHAT_TEST_MISSING_KEY", raising=False)
    built: list[Provider] = []

    class Provider(FakeLLM):
        def __init__(self, **kwargs: Any) -> None:
            self.model = kwargs["model"]
            self.sampling = kwargs["sampling"]
            built.append(self)
            super().__init__([{"text": "answer"}, {"wait": True}])

    monkeypatch.setattr("lingcore.llm.LLMClient", Provider)
    with host(tmp_path) as c:
        _, phone = pair(c)
        with c.websocket_connect(WS, headers=phone) as ws:
            hello = ws.receive_json()
            sid = hello["session"]
            assert hello["can_select_model"] is True
            assert hello["picker"] == {
                "name": "quick",
                "names": ["quick", "large", "offline"],
                "choices": [
                    {
                        "name": "quick",
                        "backend": "openai",
                        "model": "fast-chat",
                        "provider": "Custom endpoint",
                        "status": "ready",
                    },
                    {
                        "name": "large",
                        "backend": "openai",
                        "model": "full-chat",
                        "provider": "OpenAI",
                        "status": "ready",
                    },
                    {
                        "name": "offline",
                        "backend": "openai",
                        "model": "unavailable",
                        "provider": "OpenAI",
                        "status": "missing_key",
                    },
                ],
                "model": "fast-chat",
                "backend": "openai",
                "efforts": ["low", "high"],
                "effort": "low",
            }
            assert "private.example" not in json.dumps(hello)
            assert "private-test-value" not in json.dumps(hello)

            def select(**kwargs: Any) -> dict[str, Any]:
                ws.send_json({"type": "select_model", **kwargs})
                state = ws.receive_json()
                assert state["type"] == "model_state"
                assert "private" not in json.dumps(state)
                return state

            changed = select(name="quick", effort="high", confirm_history=False)
            assert changed["error"] is None
            assert changed["picker"]["effort"] == "high"
            assert built[0].sampling["reasoning_effort"] == "high"
            for invalid in (
                {"name": "large"},
                {"name": "large", "confirm_history": 1},
                {"name": "large", "confirm_history": True, "backend": "private"},
                {"name": "quick", "effort": "extreme"},
                {"name": "other", "confirm_history": True},
                {"name": "offline", "confirm_history": True},
            ):
                rejected = select(**invalid)
                assert rejected["error"] and rejected["picker"] == changed["picker"]
                assert "LINGCHAT_TEST_MISSING_KEY" not in rejected["error"]
            assert len(built) == 1
            assert c.get(API + "/sessions", headers=phone).json()["sessions"] == []

            ws.send_json({"type": "user", "text": "/status"})
            status = next(
                f["status"]
                for f in _drain_until(ws, "turn_end")
                if f["type"] == "final"
            )
            assert "high effort" in status["runtime"]
            assert not built[0].messages
            ws.send_json({"type": "user", "text": "Hello", "client_id": "phone-1"})
            _drain_until(ws, "turn_end")
            assert len(built[0].messages) == 1
            large = select(name="large", confirm_history=True, effort=None)
            assert large["error"] is None
            assert large["picker"]["efforts"] == []
            assert large["picker"]["effort"] is None
            assert built[-1].model == "full-chat"
            assert select(name="large", effort="low")["error"]
            ws.send_json({"type": "confirm_response", "id": "x", "scope": "session"})
            assert ws.receive_json()["message"] == "Unsupported mobile action"

    # A fresh host must load the stored selection with the original phone grant.
    with host(tmp_path) as c:
        with c.websocket_connect(WS + "?session=" + sid, headers=phone) as ws:
            resumed = ws.receive_json()
            assert resumed["picker"] == large["picker"]
            assert [m["text"] for m in resumed["history"]["messages"]] == [
                "Hello",
                "answer",
            ]
            ws.send_json(
                {"type": "select_model", "name": "quick", "confirm_history": True}
            )
            assert ws.receive_json()["picker"] == changed["picker"]
            assert built[-1].sampling["reasoning_effort"] == "high"
            ws.send_json({"type": "user", "text": "One more"})
            _drain_until(ws, "turn_end")
            ws.send_json({"type": "user", "text": "Wait"})
            _drain_until(ws, "text")
            ws.send_json({"type": "select_model", "name": "quick", "effort": "low"})
            busy = ws.receive_json()
            assert "finish" in busy["error"] and busy["picker"] == changed["picker"]
            ws.send_json({"type": "stop"})
            _drain_until(ws, "turn_end")
        with c.websocket_connect(WS, headers=phone) as ws:
            assert ws.receive_json()["picker"] == hello["picker"]


def test_fixed_mobile_client_has_no_controls(tmp_path: Path) -> None:
    with client(tmp_path) as c:
        _, phone = pair(c)
        with c.websocket_connect(WS, headers=phone) as ws:
            hello = ws.receive_json()
            assert hello["can_select_model"] is False and hello["picker"] is None
            ws.send_json({"type": "select_model", "name": "quick", "effort": "high"})
            reply = ws.receive_json()
            assert reply["type"] == "model_state"
            assert reply["picker"] is None and reply["error"]
