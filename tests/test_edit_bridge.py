"""Regenerate from an edited user row through the LingChat socket."""

from __future__ import annotations

import base64
from pathlib import Path
from uuid import UUID

from starlette.testclient import TestClient

from lingchat.server import create_app
from tests.test_sessions_bridge import FakeLLM, _drain_until, _write_profile


def test_edit_rewinds_tail_and_regenerates_from_edited_user_message(
    tmp_path: Path,
) -> None:
    profile = _write_profile(tmp_path)
    fake = FakeLLM(
        [
            {"text": "first answer"},
            {"text": "second answer"},
            {"text": "edited answer"},
        ]
    )
    app = create_app(profile, require_auth=False, llm_factory=lambda: fake)
    client = TestClient(app)

    with client.websocket_connect("/ws") as ws:
        sid = ws.receive_json()["session"]
        ws.send_json({"type": "user", "text": "first question"})
        _drain_until(ws, "turn_end")
        ws.send_json({"type": "user", "text": "second question"})
        _drain_until(ws, "turn_end")

        before = client.get(f"/api/sessions/{sid}").json()
        assert [message["seq"] for message in before["messages"]] == [0, 1, 2, 3]

        ws.send_json({"type": "edit", "seq": 0, "text": "edited first question"})
        edited = _drain_until(ws, "turn_end")
        accepted = next(
            message for message in edited if message["type"] == "edit_accepted"
        )
        turn_id = accepted["turn_id"]
        assert UUID(turn_id).hex == turn_id
        assert accepted == {
            "type": "edit_accepted",
            "seq": 0,
            "text": "edited first question",
            "turn_id": turn_id,
        }
        assert any(
            message["type"] == "final" and message["text"] == "edited answer"
            for message in edited
        )

    after = client.get(f"/api/sessions/{sid}").json()
    assert [(message["seq"], message["role"]) for message in after["messages"]] == [
        (0, "user"),
        (1, "assistant"),
    ]
    assert after["messages"][0]["text"] == "edited first question"
    assert after["messages"][1]["text"] == "edited answer"
    assert after["title"] == "edited first question"
    regenerated_context = [message.content for message in fake.calls[2]]
    assert "edited first question" in regenerated_context
    assert "first answer" not in regenerated_context
    assert "second question" not in regenerated_context


def test_invalid_empty_edit_does_not_mutate_session(tmp_path: Path) -> None:
    profile = _write_profile(tmp_path)
    app = create_app(
        profile,
        require_auth=False,
        llm_factory=lambda: FakeLLM([{"text": "answer"}]),
    )
    client = TestClient(app)

    with client.websocket_connect("/ws") as ws:
        sid = ws.receive_json()["session"]
        ws.send_json({"type": "user", "text": "question"})
        _drain_until(ws, "turn_end")
        ws.send_json({"type": "edit", "seq": 0, "text": "   "})
        rejected = ws.receive_json()
        assert rejected["type"] == "edit_rejected"
        assert "cannot be empty" in rejected["message"]

    data = client.get(f"/api/sessions/{sid}").json()
    assert [message["text"] for message in data["messages"]] == [
        "question",
        "answer",
    ]


def test_edit_preserves_original_attachments(tmp_path: Path) -> None:
    profile = _write_profile(tmp_path)
    fake = FakeLLM(
        [
            {"text": "first answer"},
            {"text": "image answer"},
            {"text": "edited image answer"},
        ]
    )
    app = create_app(profile, require_auth=False, llm_factory=lambda: fake)
    client = TestClient(app)
    payload = {
        "kind": "image",
        "media_type": "image/png",
        "name": "pic.png",
        "data": base64.b64encode(b"\x89PNG\r\n\x1a\nrest").decode("ascii"),
    }

    with client.websocket_connect("/ws") as ws:
        sid = ws.receive_json()["session"]
        ws.send_json({"type": "user", "text": "first question"})
        _drain_until(ws, "turn_end")
        ws.send_json(
            {"type": "user", "text": "describe this", "attachments": [payload]}
        )
        _drain_until(ws, "turn_end")

        ws.send_json({"type": "edit", "seq": 2, "text": "inspect this closely"})
        _drain_until(ws, "turn_end")

    regenerated_user = fake.calls[2][-1]
    assert regenerated_user.role == "user"
    assert regenerated_user.attachments[0].name == "pic.png"
    assert regenerated_user.content.count("[attached:") == 1
    data = client.get(f"/api/sessions/{sid}").json()
    assert data["messages"][2]["attachments"][0]["name"] == "pic.png"
    assert data["messages"][2]["text"] == "inspect this closely"
