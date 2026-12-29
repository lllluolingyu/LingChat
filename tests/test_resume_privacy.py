"""Exercise the browser and paired-device setup flow without a live provider."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from lingcore.errors import ConfigError
from lingcore.message import Message
from lingcore.sessions import SessionStore, new_session_id

from tests.agentgui_fakes.llm import FakeLLM
from tests.agentgui_fakes.socket import Socket
from tests.test_mobile import WS, pair
from tests.test_mobile_models import host
from tests.test_model_setup import launch


@pytest.fixture
def clients(monkeypatch: pytest.MonkeyPatch) -> list[FakeLLM]:
    built: list[FakeLLM] = []

    class Provider(FakeLLM):
        def __init__(self, **kwargs: Any) -> None:
            super().__init__([{"text": "answer"}])
            self.model = kwargs["model"]
            self.url = kwargs["base_url"]
            built.append(self)

    monkeypatch.setattr("lingcore.llm.LLMClient", Provider)
    return built


def fixed(root: Path, host: str) -> None:
    (root / "config.yaml").write_text(
        f"llm: {{model: same-id, base_url: https://{host}.example/v1}}\ntools: []\n"
    )


def approve(name: str = "default") -> dict[str, Any]:
    return {"type": "select_model", "name": name, "confirm_history": True}


def check_prompt(setup: dict[str, Any], reason: str = "changed") -> None:
    assert setup["destination_reason"] == reason
    assert setup["type"] == "model_setup"
    assert setup["has_history"] and setup["requires_consent"]
    assert setup["choices"] == [
        {
            "name": "default",
            "model": "same-id",
            "backend": "openai",
            "provider": "Custom endpoint",
            "status": "ready",
        }
    ]
    for marker in ("earlier question", "answer", ".example", "scope", "messages"):
        assert marker not in json.dumps(setup)


@pytest.mark.parametrize("gui", [False, True])
async def test_fixed_endpoint_change_waits_for_explicit_approval_and_pins_once(
    gui: bool, tmp_path: Path, clients: list[FakeLLM]
) -> None:
    fixed(tmp_path, "original")
    app, sid = launch(gui, tmp_path)
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        assert (await ws.recv())["type"] == "hello"
        await ws.send({"type": "user", "text": "earlier question"})
        await ws.until("turn_end")
    db = tmp_path / "sessions.db"
    with SessionStore(db) as store:
        [original] = store.list()
        prior = store.model_selection(original.id)
        assert prior is not None

    fixed(tmp_path, "changed")
    app, _ = launch(gui, tmp_path, sid)
    async with app.router.lifespan_context(app):
        async with Socket(app, sid) as ws:
            check_prompt(await ws.recv())
            for rejected in (
                {"type": "user", "text": "yes"},
                dict(approve(), confirm_history=False),
                dict(approve(), confirm_history=1),
                dict(approve(), expected_scope="forged"),
                approve("other"),
            ):
                await ws.send(rejected)
                response = await ws.recv()
                check_prompt(response)
                assert response["rejected"]
            await ws.send({"type": "retry_setup"})
            check_prompt(await ws.recv())
        with SessionStore(db) as store:
            assert store.model_selection(original.id) == prior
            assert store.list() == [original]
        assert len(clients) == 1
        async with Socket(app, sid) as ws:
            check_prompt(await ws.recv())
            await ws.send(approve())
            hello = await ws.recv()
            assert hello["type"] == "hello" and not hello.get("picker")
            assert "earlier question" in json.dumps(hello["history"])
            assert not clients[-1].messages
            await ws.send({"type": "user", "text": "next question"})
            await ws.until("turn_end")
            assert [m.content for m in clients[-1].messages[0][1:]] == [
                "earlier question",
                "answer",
                "next question",
            ]
    with SessionStore(db) as store:
        accepted = store.model_selection(original.id)
        assert accepted and accepted["scope"] != prior["scope"]
    app, _ = launch(gui, tmp_path, sid)
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        assert (await ws.recv())["type"] == "hello"


@pytest.mark.parametrize("gui", [False, True])
async def test_legacy_approval_checks_the_displayed_destination_again(
    gui: bool, tmp_path: Path, clients: list[FakeLLM], monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "models").mkdir()
    definition = tmp_path / "models/chat.yaml"
    definition.write_text("model: initial\n")
    (tmp_path / "config.yaml").write_text("llm: {ref: local/chat}\ntools: []\n")
    app, sid = launch(gui, tmp_path)
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        assert (await ws.recv())["type"] == "hello"
        await ws.send({"type": "user", "text": "earlier question"})
        await ws.until("turn_end")
    db = tmp_path / "sessions.db"
    with SessionStore(db) as store:
        [original] = store.list()
        # Simulate an existing database from before model selections.
        with store._write(original.id):
            store._conn.execute(
                "UPDATE sessions SET meta=json_remove(meta,'$.model_selection')"
            )
        history = store.messages(original.id)

    app, _ = launch(gui, tmp_path, sid)
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        initial = await ws.recv()
        assert initial["destination_reason"] == "unknown"
        assert (
            initial["requires_consent"] and initial["choices"][0]["model"] == "initial"
        )
        definition.write_text("model: replacement\n")
        await ws.send(approve())
        fresh = await ws.recv()
        assert fresh["destination_reason"] == "changed"
        assert (
            fresh["requires_consent"] and fresh["choices"][0]["model"] == "replacement"
        )
        assert len(clients) == 1
        with monkeypatch.context() as patch:

            def fail(*args: Any) -> None:
                raise ConfigError("private failure")

            patch.setattr("lingcore.agent.build_guardrail", fail)
            await ws.send(approve())
            error = await ws.recv()
            assert error["type"] == "model_setup" and not error["choices"]
            assert "private failure" not in json.dumps(error)
        with SessionStore(db) as store:
            assert store.model_selection(original.id) is None
            assert store.messages(original.id) == history
        await ws.send({"type": "retry_setup"})
        assert (await ws.recv())["requires_consent"]
        await ws.send(approve())
        assert (await ws.recv())["type"] == "hello"
    with SessionStore(db) as store:
        assert store.model_selection(original.id)["name"] == "default"


def test_paired_phone_requires_consent_for_a_legacy_chat(
    tmp_path: Path, clients: list[FakeLLM]
) -> None:
    fixed(tmp_path, "private")
    sid = new_session_id()
    with SessionStore(tmp_path / "sessions.db") as store:
        store.append(sid, Message.user("earlier question"))
        store.append(sid, Message.assistant("answer"))
    with host(tmp_path) as client:
        _, phone = pair(client)
        url = WS + "?session=" + sid
        with client.websocket_connect(url, headers=phone) as ws:
            setup = ws.receive_json()
            check_prompt(setup, "unknown")
            assert "hint" not in setup and "key_env" not in setup
            ws.send_json({"type": "retry_setup"})
            assert ws.receive_json() == setup
            ws.send_json(dict(approve(), confirm_history="yes"))
            assert ws.receive_json()["rejected"]
        assert not clients
        with client.websocket_connect(url, headers=phone) as ws:
            check_prompt(ws.receive_json(), "unknown")
            ws.send_json(approve())
            hello = ws.receive_json()
            assert hello["type"] == "hello" and hello["session"] == sid
            assert "earlier question" in json.dumps(hello["history"])
            assert len(clients) == 1 and not clients[0].messages
    with host(tmp_path) as client, client.websocket_connect(url, headers=phone) as ws:
        assert ws.receive_json()["type"] == "hello"
