"""AgentGUI is a viewer of LingCore's committed history."""

from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
from typing import Any

import pytest
from httpx import ASGITransport, AsyncClient
from lingcore.guardrails import NoopGuardrail
from lingcore.plugins import (
    HookFactory,
    HookRunner,
    PluginHooks,
    UserMessageDecision,
    UserMessageEvent,
)
from lingcore.sessions import SessionStore

from agentgui.catalog import ModelEntry
from agentgui.store import Store
from tests.agentgui_fakes.socket import Socket

AUTH = {"X-AgentGUI-Token": "secret"}


def attachment() -> dict[str, str]:
    return {
        "kind": "text",
        "media_type": "text/plain",
        "name": "private.txt",
        "data": base64.b64encode(b"private-attachment-body").decode(),
    }


def config(rec: Any, enabled: bool) -> Path:
    path = Path(rec.options["profile"])
    path.write_text(
        path.read_text() + f"sessions:\n  enabled: {str(enabled).lower()}\n"
    )
    return path.parent


@pytest.mark.parametrize("enabled", [True, False])
@pytest.mark.parametrize("block", [True, False])
async def test_pre_admission_reconnect_and_reopen(
    app_factory: Any, enabled: bool, block: bool
) -> None:
    waiting = asyncio.Event()
    proceed = asyncio.Event()

    class Gate(PluginHooks):
        async def user_message(
            self, event: UserMessageEvent
        ) -> UserMessageDecision | None:
            waiting.set()
            await proceed.wait()
            return UserMessageDecision.block("rejected") if block else None

    class Transform(NoopGuardrail):
        async def pre_input(self, text: str) -> str:
            return "accepted-title"

    app, rec, model = app_factory([{"text": "assistant-body"}])
    root = config(rec, enabled)
    store = app.state.store
    marker = "raw-user-marker"
    payload = attachment()
    async with Socket(app, rec.id) as ws:
        hello = await ws.recv()
        assert hello["temporary"] is (not enabled)
        agent = app.state.sessions[rec.id].backend.agent
        agent.guardrail = Transform()
        agent._hooks = HookRunner(
            [HookFactory("gate", root, Gate, "gate")], agent.tool_ctx
        )
        await ws.send({"type": "user", "text": marker, "attachments": [payload]})
        await asyncio.wait_for(waiting.wait(), 2)
        try:
            assert not store.cached_turns(rec.id)
            assert store.get(rec.id).title == "New chat"
            assert not (Path(rec.workspace) / "attachments").exists()
        finally:
            proceed.set()
        frames = await ws.until("turn_end")
        assert bool(model.messages) is (not block)
        assert any(f["type"] == "error" for f in frames) is block
    async with Socket(app, rec.id) as ws:
        hello = await ws.recv()
        history = json.dumps(hello["history"])
        assert marker not in history
        assert ("assistant-body" in history) is (not block)
        assert hello["title"] == ("New chat" if block else "accepted-title")
        assert (Path(rec.workspace) / "attachments" / "private.txt").exists() is (
            not block
        )
        if not block:
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test", headers=AUTH
            ) as client:
                response = await client.get(
                    f"/api/sessions/{rec.id}/messages/0/attachments/0"
                )
                assert response.content == b"private-attachment-body"
                assert (
                    await client.patch(
                        f"/api/sessions/{rec.id}", json={"title": "my-custom-title"}
                    )
                ).status_code == 200
    # Check the actual file via a separate connection, including its WAL.
    disk = Store(root / "gui.db")
    try:
        durable = json.dumps(disk.cached_turns(rec.id))
        record = disk.get(rec.id)
        assert marker not in durable + str(record)
        assert "assistant-body" not in durable and payload["data"] not in durable
        if not enabled or block:
            assert "my-custom-title" not in str(record)
            assert "accepted-title" not in str(record)
        else:
            assert record and record.title == "my-custom-title"
            assert record.native_id
            with SessionStore(root / "sessions.db") as native:
                assert (
                    native.messages(record.native_id)[0].input_text == "accepted-title"
                )
    finally:
        disk.close()
    assert (root / "sessions.db").exists() is enabled


async def test_ask_respects_narrow_initial_set(app_factory: Any) -> None:
    app, rec, _ = app_factory(tools=["list_dir", "read_file"])
    path = Path(rec.options["profile"])
    path.write_text(path.read_text() + "initial_tools: [list_dir]\n")
    async with Socket(app, rec.id) as ws:
        await ws.recv()
        profile = app.state.sessions[rec.id].backend.profile
        assert profile.initial_tool_set() == {"list_dir"}


@pytest.mark.parametrize("malformed", [False, True])
def test_no_shared_fallback_for_unavailable_private_database(
    tmp_path: Path, malformed: bool
) -> None:
    blocked = tmp_path / "file"
    blocked.write_text("unchanged")
    store = Store(blocked if malformed else blocked / "sessions.db")
    try:
        assert store.temporary
        assert store.db.execute("PRAGMA database_list").fetchone()[2] == ""
        assert store.db.execute("PRAGMA max_page_count").fetchone()[0] <= 16384
        entry = ModelEntry("codex", "Codex", "codex")
        rec = store.create(entry, str(tmp_path))
        assert store.get(rec.id)
        assert blocked.read_text() == "unchanged"
    finally:
        store.close()


async def test_delete_only_owned_native_and_preserve_fork_and_lease(
    app_factory: Any,
) -> None:
    from lingcore.message import Message
    from lingcore.sessions import new_session_id

    app, rec, _ = app_factory()
    root = config(rec, True)
    saved = Path(rec.workspace) / "attachments/private.txt"
    async with Socket(app, rec.id) as ws:
        await ws.recv()
        await ws.send({"type": "user", "text": "hello", "attachments": [attachment()]})
        await ws.until("turn_end")
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test", headers=AUTH
    ) as client:
        response = await client.post(f"/api/sessions/{rec.id}/fork", json={})
        assert response.status_code == 200
        fork = response.json()
        original = app.state.store.get(rec.id).native_id
        with SessionStore(root / "sessions.db") as native:
            lease = native.acquire_session(fork["native_id"])
            assert (
                await client.delete(f"/api/sessions/{fork['id']}")
            ).status_code == 409
            assert app.state.store.get(fork["id"])
            native.release_session(lease)
            assert (await client.delete(f"/api/sessions/{rec.id}")).status_code == 200
            assert native.get(original) is None and native.get(fork["native_id"])
            assert saved.exists()
            assert (
                await client.delete(f"/api/sessions/{fork['id']}")
            ).status_code == 200
            assert native.get(fork["native_id"]) is None and not saved.exists()
            foreign = new_session_id()
            native.append(foreign, Message.user("original"))
            view = app.state.store.create(
                app.state.catalog.entries["fake"], rec.workspace, native_id=foreign
            )
            assert (await client.delete(f"/api/sessions/{view.id}")).status_code == 200
            assert native.get(foreign)


async def test_ask_gated_shell_needs_activation_then_new_batch_then_approval(
    app_factory: Any,
) -> None:
    from lingcore.message import ToolCall
    from lingcore.skills import Skill

    def shell(cid: str) -> ToolCall:
        return ToolCall(id=cid, name="run_shell", arguments={"command": "echo example"})

    activation = ToolCall(
        id="activate", name="activate_skill", arguments={"name": "inspect"}
    )
    app, rec, _ = app_factory(
        [
            {"tool_calls": [activation, shell("early")]},
            {"tool_calls": [shell("later")]},
            {"text": "done"},
        ],
        tools=["activate_skill", "run_shell", "write_file", "list_dir"],
    )
    path = Path(rec.options["profile"])
    path.write_text(path.read_text() + "skill_gated_tools: [run_shell,write_file]\n")
    async with Socket(app, rec.id) as ws:
        await ws.recv()
        agent = app.state.sessions[rec.id].backend.agent
        agent.skill_state.skills["inspect"] = Skill(
            "inspect", "inspect", ("write_file", "run_shell"), "instructions"
        )

        def tools() -> set[str]:
            return {
                item["function"]["name"] for item in agent._effective_tool_schemas()
            }

        assert tools() == {"activate_skill", "list_dir"}
        await ws.send({"type": "user", "text": "inspect"})
        first = (await ws.until("approval"))[-1]
        assert first["kind"] == "other" and first["options"] == ["once", "deny"]
        assert "run_shell" in first["detail"] and "write_file" not in first["detail"]
        await ws.send(
            {"type": "approval_response", "id": first["id"], "decision": "once"}
        )
        events = await ws.until("approval")
        assert any(
            e["type"] == "tool_result" and not e["ok"] and e["id"] == "early"
            for e in events
        )
        assert tools() == {"activate_skill", "list_dir", "run_shell"}
        ask = events[-1]
        assert ask["kind"] == "shell" and ask["options"] == ["once", "deny"]
        await ws.send(
            {"type": "approval_response", "id": ask["id"], "decision": "session"}
        )
        events = await ws.until("turn_end")
        assert any(
            e["type"] == "tool_result" and not e["ok"] and e["id"] == "later"
            for e in events
        )
        assert not agent.tool_ctx.command_grants
