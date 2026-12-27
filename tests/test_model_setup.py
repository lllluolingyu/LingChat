"""Interactive model setup through the production browser and phone sockets."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from fastapi import FastAPI

from agentgui import diagnostics
from agentgui.catalog import Catalog, ModelEntry
from agentgui.server import create_app as create_gui
from lingchat.server import create_app as create_chat
from tests.agentgui_fakes.llm import FakeLLM
from tests.agentgui_fakes.socket import Socket
from tests.test_mobile import WS, pair
from tests.test_mobile_models import host

CONFIG = """
name: example
llm:
  select: primary
  options:
    primary:
      model: example-chat
      base_url: https://private.example/v1
      api_key_env: LOCAL_MODEL_KEY
    local: {model: tiny}
    broken: {ref: local/absent}
tools: []
"""


@pytest.fixture
def clients(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    (tmp_path / "config.yaml").write_text(CONFIG)
    (tmp_path / ".env").write_text("LOCAL_MODEL_KEY=\n")
    built: list[str] = []

    class Provider(FakeLLM):
        def __init__(self, **kwargs: Any) -> None:
            built.append(kwargs["model"])
            self.model = kwargs["model"]
            super().__init__([{"text": "reply"}])

    monkeypatch.setattr("lingcore.llm.LLMClient", Provider)
    return built


def launch(gui: bool, root: Path, sid: str = "") -> tuple[FastAPI, str]:
    if not gui:
        return create_chat(root, auth_token="secret"), sid or uuid4().hex
    entry = ModelEntry("one", "One", "lingcore", options={"profile": str(root)})
    app = create_gui(
        catalog=Catalog([entry]), store_path=root / "gui.db", auth_token="secret"
    )
    return app, sid or app.state.store.create(entry, str(root)).id


@pytest.mark.parametrize("gui", [False, True])
async def test_missing_key_setup_rejects_implicit_or_unknown_choices(
    gui: bool, tmp_path: Path, clients: list[str]
) -> None:
    app, sid = launch(gui, tmp_path)
    async with app.router.lifespan_context(app):
        async with Socket(app, sid) as ws:
            first = await ws.recv()
            assert first["type"] == "model_setup" and not first["has_history"]
            assert "LOCAL_MODEL_KEY" in first["hint"]
            assert "private.example" not in json.dumps(first)
            assert first["choices"][1]["model"] == "tiny"
            assert [o["status"] for o in first["choices"]] == [
                "missing_key",
                "ready",
                "invalid",
            ]
            async with Socket(app, sid) as busy:
                assert (await busy.recv())["type"] == "session_busy"
            for change in [
                {"type": "user", "text": "ignored"},
                {"type": "select_model", "name": "local"},
                {"type": "select_model", "name": "local", "confirm_history": 1},
                {
                    "type": "select_model",
                    "name": "local",
                    "confirm_history": True,
                    "url": "x",
                },
                {"type": "select_model", "name": "broken", "confirm_history": True},
                {"type": "select_model", "name": "unknown", "confirm_history": True},
            ]:
                await ws.send(change)
                assert (await ws.recv())["rejected"] is True
            await ws.send({"type": "retry_setup"})
            assert await ws.recv() == first
            assert not clients
        # Disconnecting the setup screen must release the reservation.
        async with Socket(app, sid) as ws:
            assert (await ws.recv())["type"] == "model_setup"
            await ws.send(
                {"type": "select_model", "name": "local", "confirm_history": True}
            )
            hello = await ws.recv()
            assert hello["type"] == "hello" and hello["session"] == sid
            assert hello["picker"]["name"] == "local"
            assert not any(hello["history"].get(k) for k in ("messages", "turns"))
            assert clients == ["tiny"]


@pytest.mark.parametrize("gui", [False, True])
async def test_lost_credentials_reopen_only_with_explicit_consent(
    gui: bool, tmp_path: Path, clients: list[str]
) -> None:
    env = tmp_path / ".env"
    env.write_text("LOCAL_MODEL_KEY=demo-only\n")
    app, sid = launch(gui, tmp_path)
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        assert (await ws.recv())["picker"]["name"] == "primary"
        await ws.send({"type": "user", "text": "saved question"})
        await ws.until("turn_end")
    env.write_text("LOCAL_MODEL_KEY=\n")
    app, _ = launch(gui, tmp_path, sid)
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        setup = await ws.recv()
        assert setup["type"] == "model_setup" and setup["has_history"]
        assert "saved question" not in json.dumps(setup)
        await ws.send(
            {"type": "select_model", "name": "local", "confirm_history": False}
        )
        assert (await ws.recv())["rejected"] is True
        assert clients == ["example-chat"]
        await ws.send(
            {"type": "select_model", "name": "local", "confirm_history": True}
        )
        hello = await ws.recv()
        assert "saved question" in json.dumps(hello["history"])
        assert hello["picker"]["name"] == "local"
    app, _ = launch(gui, tmp_path, sid)
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        assert (await ws.recv())["picker"]["name"] == "local"


def test_phone_setup_does_not_receive_local_diagnostics(
    tmp_path: Path, clients: list[str]
) -> None:
    with host(tmp_path) as client:
        _, phone = pair(client)
        with client.websocket_connect(WS, headers=phone) as ws:
            setup = ws.receive_json()
            assert setup["type"] == "model_setup" and setup["profile_id"]
            for sensitive in (
                "private.example",
                "LOCAL_MODEL_KEY",
                "absent",
                str(tmp_path),
            ):
                assert sensitive not in json.dumps(setup)
            ws.send_json(
                {"type": "select_model", "name": "local", "confirm_history": True}
            )
            hello = ws.receive_json()
            assert hello["profile_id"] == setup["profile_id"]
            assert hello["picker"]["name"] == "local"
            assert clients == ["tiny"]


async def test_agentgui_diagnostics_report_each_local_choice(
    tmp_path: Path, clients: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    async def probe(*args: Any) -> tuple[bool, str]:
        return True, "available"

    monkeypatch.setattr(diagnostics, "probe", probe)
    monkeypatch.setattr(diagnostics, "has_bwrap", lambda: True)
    path = str(tmp_path)
    entry = ModelEntry("one", "One", "lingcore", options={"profile": path})
    report = await diagnostics.doctor(Catalog([entry]))
    checks = [c for c in report["checks"] if c["name"] == f"Profile: {path}"]
    assert [c["ok"] for c in checks] == [False, True, False]
    assert "LOCAL_MODEL_KEY" in checks[0]["detail"]
    assert "tiny" in checks[1]["detail"]
    assert "broken" in checks[2]["detail"]
    assert "private.example" not in json.dumps(checks)
    assert not clients


@pytest.mark.parametrize("gui", [False, True])
async def test_retry_rechecks_local_access_without_a_new_socket_or_auto_selection(
    gui: bool, tmp_path: Path, clients: list[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / ".env").write_text("")
    monkeypatch.delenv("LOCAL_MODEL_KEY", raising=False)
    app, sid = launch(gui, tmp_path)
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        setup = await ws.recv()
        assert setup["type"] == "model_setup" and not clients
        assert (
            setup["unavailable"] == "primary" and setup["key_env"] == "LOCAL_MODEL_KEY"
        )
        monkeypatch.setenv("LOCAL_MODEL_KEY", "ready-now-secret")
        await ws.send({"type": "retry_setup"})
        hello = await ws.recv()
        assert hello["type"] == "hello" and hello["session"] == sid
        assert hello["picker"]["name"] == "primary"
        assert clients == ["example-chat"]
        assert "ready-now-secret" not in json.dumps(hello)


async def test_broken_profile_errors_do_not_echo_expanded_values(
    tmp_path: Path,
) -> None:
    (tmp_path / ".env").write_text("BROKEN=private-test-value\n")
    (tmp_path / "config.yaml").write_text(
        "name: test\nllm:\n  model: demo\n  transport: ${BROKEN}\ntools: []\n"
    )
    app, sid = launch(True, tmp_path)
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        error = await ws.recv()
        assert error["type"] == "error" and "doctor" in error["message"]
        assert "private-test-value" not in json.dumps(error)
        assert (await ws.recv())["code"] == 4411


@pytest.mark.parametrize("gui", [False, True])
async def test_sign_out_cannot_commit_an_edit_before_replacement_is_ready(
    gui: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "config.yaml").write_text(
        "name: test\nllm: {ref: builtin/chatgpt}\ntools: []\n"
    )
    connected = True

    def check(*args: Any, **kwargs: Any) -> str | None:
        return None if connected else "Sign in again"

    class Provider(FakeLLM):
        def __init__(self, **kwargs: Any) -> None:
            self.model = kwargs["model"]
            super().__init__([{"text": "answer"}])

    monkeypatch.setattr("lingcore._siwc_readiness.account_problem", check)
    monkeypatch.setattr("lingcore.llm_responses.SIWCResponsesLLMClient", Provider)
    app, sid = launch(gui, tmp_path)
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        assert (await ws.recv())["type"] == "hello"
        await ws.send({"type": "user", "text": "old question"})
        await ws.until("turn_end")
        runtime = app.state.sessions[sid]
        backend = runtime.backend if gui else runtime
        original = backend.agent
        connected = False
        edit = {"type": "edit", "seq": 0, "text": "new question"}
        await ws.send(edit)
        assert (await ws.recv())["type"] == "edit_rejected"
        assert backend.agent is original
        assert [m.content for m in original.context.messages] == [
            "old question",
            "answer",
        ]
        connected = True
        await ws.send(edit)
        assert (await ws.until("turn_end"))[0]["type"] == "edit_accepted"
        assert [m.content for m in backend.agent.context.messages] == [
            "new question",
            "answer",
        ]
