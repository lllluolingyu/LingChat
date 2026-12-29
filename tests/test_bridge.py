"""Tests for the LingChat WebSocket bridge.

These drive the real FastAPI app via Starlette's TestClient, but with a scripted
fake LLM injected through ``create_app(llm_factory=...)`` — no network, no model,
no API key. ``tests/fakes.py`` from the lingcore repo isn't shipped, so the fake
is defined locally here.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, AsyncIterator

import pytest
from lingcore.errors import LLMStreamError
from lingcore.guardrails import NoopGuardrail
from lingcore.llm import LLMChunk
from lingcore.message import Message, ToolCall
from starlette.testclient import TestClient

from lingchat.server import create_app


class FakeLLM:
    """Scripted stand-in for LLMClient: pops one turn per ``stream`` call."""

    def __init__(self, turns: list[dict[str, Any]]) -> None:
        self._turns = list(turns)

    async def stream(
        self, messages: list[Message], tools: list[dict[str, Any]] | None = None
    ) -> AsyncIterator[LLMChunk]:
        if not self._turns:
            yield LLMChunk(tool_calls=None, finish_reason="stop")
            return
        turn = self._turns.pop(0)
        text = turn.get("text", "")
        for i in range(0, len(text), 4):
            yield LLMChunk(text_delta=text[i : i + 4])
        yield LLMChunk(tool_calls=turn.get("tool_calls"), finish_reason="stop")


def _write_profile(tmp_path: Path, tools: list[str]) -> Path:
    ws = tmp_path / "ws"
    ws.mkdir()
    cfg = tmp_path / "config.yaml"
    cfg.write_text(
        "name: test\n"
        f"workspace: {ws}\n"
        "llm:\n"
        "  model: fake\n"
        f"tools: {tools}\n"
        "tool_options:\n"
        "  run_shell:\n"
        "    require_confirmation: true\n",
        encoding="utf-8",
    )
    return cfg


def _drain_until(ws, stop_type: str) -> list[dict]:
    msgs = []
    while True:
        m = ws.receive_json()
        msgs.append(m)
        if m["type"] == stop_type:
            return msgs


def test_hello_then_streamed_text_and_final(tmp_path):
    profile = _write_profile(tmp_path, tools=[])
    app = create_app(
        profile,
        require_auth=False,
        llm_factory=lambda: FakeLLM([{"text": "Hello there!"}]),
    )
    with TestClient(app).websocket_connect("/ws") as ws:
        hello = ws.receive_json()
        assert hello["type"] == "hello"
        assert hello["agent"] == "test"

        ws.send_json({"type": "user", "text": "hi"})
        msgs = _drain_until(ws, "turn_end")
        text = "".join(m["text"] for m in msgs if m["type"] == "text")
        assert text == "Hello there!"
        assert any(m["type"] == "final" for m in msgs)


@pytest.mark.parametrize("payload", ["", "{", "not json", "[]", "null", '"hello"'])
def test_invalid_protocol_message_keeps_connection_usable(tmp_path, payload):
    profile = _write_profile(tmp_path, tools=[])
    app = create_app(
        profile,
        require_auth=False,
        llm_factory=lambda: FakeLLM([{"text": "Still connected!"}]),
    )
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            assert ws.receive_json()["type"] == "hello"

            for _ in range(2):
                ws.send_text(payload)
                assert ws.receive_json() == {
                    "type": "error",
                    "message": "invalid protocol message",
                }

            ws.send_json({"type": "user", "text": "hi"})
            msgs = _drain_until(ws, "turn_end")
            assert "".join(m["text"] for m in msgs if m["type"] == "text") == (
                "Still connected!"
            )
            assert any(
                m["type"] == "final" and m["text"] == "Still connected!" for m in msgs
            )
            assert not any(m["type"] == "error" for m in msgs)


def test_shell_confirm_round_trip_approved(tmp_path):
    profile = _write_profile(tmp_path, tools=["run_shell"])
    turns = [
        {
            "tool_calls": [
                ToolCall(id="c1", name="run_shell", arguments={"command": "echo hi"})
            ]
        },
        {"text": "done"},
    ]
    app = create_app(profile, require_auth=False, llm_factory=lambda: FakeLLM(turns))
    with TestClient(app).websocket_connect("/ws") as ws:
        assert ws.receive_json()["type"] == "hello"
        ws.send_json({"type": "user", "text": "run echo"})

        # Collect events until the agent asks us to confirm the command.
        saw_tool_call = False
        while True:
            m = ws.receive_json()
            if m["type"] == "tool_call":
                saw_tool_call = True
                assert m["name"] == "run_shell"
                assert m["id"] == "c1"
            if m["type"] == "confirm":
                assert m["command"] == "echo hi"
                break
        assert saw_tool_call

        ws.send_json({"type": "confirm_response", "id": m["id"], "approved": True})

        msgs = _drain_until(ws, "turn_end")
        results = [m for m in msgs if m["type"] == "tool_result"]
        assert results and results[0]["ok"] is True
        assert results[0]["id"] == "c1"
        assert "hi" in results[0]["content"]
        assert any(m["type"] == "final" and m["text"] == "done" for m in msgs)


def test_tool_ids_pair_results_with_calls(tmp_path):
    """Two calls to the *same* tool in one turn are distinguishable only by
    call id — the substrate of the browser's tool-card pairing."""
    profile = _write_profile(tmp_path, tools=["read_file"])
    (tmp_path / "ws" / "notes.txt").write_text("hello notes\n", encoding="utf-8")
    turns = [
        {
            "tool_calls": [
                ToolCall(id="a1", name="read_file", arguments={"path": "notes.txt"}),
                ToolCall(id="a2", name="read_file", arguments={"path": "missing.txt"}),
            ]
        },
        {"text": "done"},
    ]
    app = create_app(profile, require_auth=False, llm_factory=lambda: FakeLLM(turns))
    with TestClient(app).websocket_connect("/ws") as ws:
        assert ws.receive_json()["type"] == "hello"
        ws.send_json({"type": "user", "text": "read both"})
        msgs = _drain_until(ws, "turn_end")

    calls = {m["id"]: m for m in msgs if m["type"] == "tool_call"}
    results = {m["id"]: m for m in msgs if m["type"] == "tool_result"}
    assert set(calls) == {"a1", "a2"}
    assert set(results) == {"a1", "a2"}
    assert calls["a1"]["arguments"]["path"] == "notes.txt"
    assert results["a1"]["ok"] is True
    assert results["a2"]["ok"] is False  # missing file → failed result


def test_shell_confirm_round_trip_denied(tmp_path):
    profile = _write_profile(tmp_path, tools=["run_shell"])
    turns = [
        {
            "tool_calls": [
                ToolCall(id="c1", name="run_shell", arguments={"command": "rm -rf /"})
            ]
        },
        {"text": "ok, skipped"},
    ]
    app = create_app(profile, require_auth=False, llm_factory=lambda: FakeLLM(turns))
    with TestClient(app).websocket_connect("/ws") as ws:
        assert ws.receive_json()["type"] == "hello"
        ws.send_json({"type": "user", "text": "danger"})

        while (question := ws.receive_json())["type"] != "confirm":
            pass
        ws.send_json({"type": "confirm_response", "approved": True})  # no id
        ws.send_json(
            {"type": "confirm_response", "id": question["id"], "approved": False}
        )

        msgs = _drain_until(ws, "turn_end")
        results = [m for m in msgs if m["type"] == "tool_result"]
        # Denied command becomes a failed tool result fed back to the model.
        assert results and results[0]["ok"] is False
        assert "declined" in results[0]["content"]


def test_shell_confirm_non_boolean_fails_closed(tmp_path):
    profile = _write_profile(tmp_path, tools=["run_shell"])
    turns = [
        {
            "tool_calls": [
                ToolCall(
                    id="c1",
                    name="run_shell",
                    arguments={"command": "echo must-not-run"},
                )
            ]
        },
        {"text": "denied"},
    ]
    app = create_app(
        profile,
        require_auth=False,
        llm_factory=lambda: FakeLLM(turns),
    )
    with TestClient(app).websocket_connect("/ws") as ws:
        ws.receive_json()  # hello
        ws.send_json({"type": "user", "text": "danger"})
        while True:
            message = ws.receive_json()
            if message["type"] == "confirm":
                confirm_id = message["id"]
                break

        # A client bug must not turn a truthy string into authorization.
        ws.send_json(
            {"type": "confirm_response", "id": confirm_id, "approved": "false"}
        )
        messages = _drain_until(ws, "turn_end")

    result = next(message for message in messages if message["type"] == "tool_result")
    assert result["ok"] is False
    assert "declined" in result["content"]


@pytest.mark.parametrize("guarded", ["Partial answer", ""])
def test_incomplete_response_is_visible_live_and_after_reload(
    tmp_path, monkeypatch, guarded
):
    class Redactor(NoopGuardrail):
        async def post_output(self, text):
            assert text == "SECRET"
            return guarded

    monkeypatch.setattr("lingcore.agent.build_guardrail", lambda *args: Redactor())

    class CutOffLLM:
        async def stream(self, messages, tools=None):
            yield LLMChunk(text_delta="SECRET")
            raise LLMStreamError(
                "provider private detail",
                retryable=False,
                finish_reason="length",
                limit_hint="thinking",
            )

    profile = _write_profile(tmp_path, tools=[])
    app = create_app(profile, require_auth=False, llm_factory=CutOffLLM)
    with TestClient(app) as client:
        with client.websocket_connect("/ws") as ws:
            sid = ws.receive_json()["session"]
            ws.send_json({"type": "user", "text": "hi"})
            messages = _drain_until(ws, "turn_end")
            error = next(m for m in messages if m["type"] == "error")
            assert error["finish_reason"] == "length"
            assert error["partial_content"] == guarded
            assert "reduce the thinking budget" in error["message"]
            assert "SECRET" not in repr(
                messages
            ) and "provider private detail" not in repr(messages)
            assert not any(m["type"] == "final" for m in messages)
        saved = client.get(f"/api/sessions/{sid}").json()["messages"][-1]
        assert saved["text"] == guarded
        assert saved["finish_reason"] == "length"
        assert saved["error"] == error["message"]
