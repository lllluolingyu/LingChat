"""In-session LingCore model selectors for both real WebSocket services."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from lingcore.message import ToolCall
from lingcore.profiles import initialize_profile

from agentgui.catalog import Catalog, ModelEntry
from agentgui.server import create_app as create_gui
from lingchat.server import create_app as create_legacy
from tests.agentgui_fakes.llm import FakeLLM
from tests.agentgui_fakes.socket import Socket


@pytest.mark.parametrize("gui", [False, True])
async def test_model_picker_is_local_confirmed_and_session_scoped(
    gui: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = tmp_path / "config.yaml"
    cfg.write_text("""
name: support
llm:
  select: quick
  options:
    quick:
      model: local-chat
      base_url: https://private.example/v1
      api_key_env: PRIVATE_KEY
      effort: {select: low, options: [low, high]}
    slow: {model: large}
tools: []
""")
    (tmp_path / ".env").write_text("PRIVATE_KEY=never-forward-this")
    gate = asyncio.Event()
    built: list[str] = []

    class Provider(FakeLLM):
        def __init__(self, **kwargs: Any) -> None:
            built.append(kwargs["model"])
            self.model = kwargs["model"]
            self.sampling = kwargs["sampling"]
            super().__init__([{"wait": gate, "text": "done"}])

    monkeypatch.setattr("lingcore.llm.LLMClient", Provider)
    if gui:
        entry = ModelEntry("one", "One", "lingcore", options={"profile": str(cfg)})
        app = create_gui(
            catalog=Catalog([entry]),
            store_path=tmp_path / "gui.db",
            auth_token="secret",
        )
        sid = app.state.store.create(entry, str(tmp_path)).id
        other = app.state.store.create(entry, str(tmp_path)).id
    else:
        app = create_legacy(cfg, auth_token="secret")
        sid, other = uuid4().hex, uuid4().hex
    async with app.router.lifespan_context(app):
        async with Socket(app, sid) as ws:
            hello = await ws.recv()
            assert hello["picker"]["names"] == ["quick", "slow"]
            assert hello["picker"]["efforts"] == ["low", "high"]
            assert "never-forward-this" not in json.dumps(hello)
            assert "private.example" not in json.dumps(hello)
            await ws.send({"type": "select_model", "name": "quick", "effort": "high"})
            assert (await ws.recv())["picker"]["effort"] == "high"
            await ws.send(
                {"type": "select_model", "name": "slow", "confirm_history": "yes"}
            )
            rejected = await ws.recv()
            assert rejected["error"] and rejected["picker"]["name"] == "quick"
            await ws.send(
                {"type": "select_model", "name": "invalid", "confirm_history": True}
            )
            assert (await ws.recv())["error"]
            await ws.send({"type": "user", "text": "one user message"})
            await ws.until("text")
            await ws.send(
                {"type": "select_model", "name": "slow", "confirm_history": True}
            )
            assert (await ws.recv())["error"]
            gate.set()
            await ws.until("turn_end")
            await asyncio.sleep(0)
            await ws.send(
                {"type": "select_model", "name": "slow", "confirm_history": True}
            )
            reply = await ws.recv()
            assert reply["type"] == "model_state" and reply["error"] is None
            assert reply["picker"]["model"] == "large"
            assert reply["picker"]["efforts"] == []
            await ws.send({"type": "edit", "seq": 0, "text": "an edited message"})
            edited = await ws.until("turn_end")
            assert edited[0]["type"] == "edit_accepted"
            assert built == ["local-chat", "large", "large"]
            assert any(frame["type"] == "text" for frame in edited)
        async with Socket(app, other) as fresh:
            assert (await fresh.recv())["picker"]["name"] == "quick"
        async with Socket(app, sid) as resumed:
            hello = await resumed.recv()
            assert hello["picker"]["name"] == "slow"
            assert "select_model" not in str(hello["history"])
            await resumed.send(
                {"type": "select_model", "name": "quick", "confirm_history": True}
            )
            assert (await resumed.recv())["picker"]["effort"] == "high"


async def test_psycho_memory_moves_between_open_web_frontends_only_on_approval(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = initialize_profile("psycho", destination=tmp_path / "support")
    (root / ".env").write_text(
        "LINGCORE_PSYCHO_BACKEND=gpt\nLINGCORE_SEARCH_PROVIDER=deepseek\n"
        "PSYCHO_SEARCH_API_KEY=test-search-only\n"
    )
    clients: list[FakeLLM] = []

    class SupportClient(FakeLLM):
        def __init__(self, **kwargs: Any) -> None:
            self.model = kwargs["model"]
            self.sampling = kwargs["sampling"]
            if not clients:
                turns = [
                    {
                        "tool_calls": [
                            ToolCall(
                                id="save",
                                name="memory",
                                arguments={
                                    "action": "remember",
                                    "key": "pace",
                                    "content": "slow walks",
                                },
                            )
                        ]
                    },
                    {"text": "saved"},
                    {"text": "after deletion"},
                ]
            else:
                turns = [
                    {"text": "first visit"},
                    {
                        "tool_calls": [
                            ToolCall(
                                id="delete",
                                name="memory",
                                arguments={"action": "forget", "key": "pace"},
                            )
                        ]
                    },
                    {"text": "forgotten"},
                    {
                        "tool_calls": [
                            ToolCall(
                                id="search",
                                name="search_web",
                                arguments={"query": "public details"},
                            )
                        ]
                    },
                    {"text": "declined"},
                ]
            super().__init__(turns)
            clients.append(self)

    monkeypatch.setattr(
        "lingcore._siwc_readiness.account_problem", lambda *_, **__: None
    )
    monkeypatch.setattr("lingcore.llm_responses.SIWCResponsesLLMClient", SupportClient)
    entry = ModelEntry("support", "Support", "lingcore", options={"profile": str(root)})
    gui = create_gui(
        catalog=Catalog([entry]), store_path=tmp_path / "gui.db", auth_token="secret"
    )
    sid = gui.state.store.create(entry, str(tmp_path), autonomy="ask").id
    legacy = create_legacy(root, auth_token="secret")
    async with (
        legacy.router.lifespan_context(legacy),
        gui.router.lifespan_context(gui),
        Socket(legacy, uuid4().hex) as writer,
    ):
        assert (await writer.recv())["picker"]["name"] == "gpt"
        async with Socket(gui, sid) as reader:
            assert (await reader.recv())["picker"]["name"] == "gpt"
            await reader.send({"type": "user", "text": "hello"})
            await reader.until("turn_end")
            assert "slow walks" not in clients[1].messages[0][0].content

            await writer.send({"type": "user", "text": "remember my pace"})
            confirm = (await writer.until("confirm"))[-1]
            assert "slow walks" in str(confirm)
            assert not (root / "memory.md").exists()
            await writer.send(
                {"type": "confirm_response", "id": confirm["id"], "approved": True}
            )
            await writer.until("turn_end")
            assert "slow walks" in (root / "memory.md").read_text()

            await reader.send({"type": "user", "text": "forget my pace"})
            approval = (await reader.until("approval"))[-1]
            assert "slow walks" in clients[1].messages[1][0].content
            assert "remember my pace" not in str(clients[1].messages[1])
            assert "slow walks" in str(approval)
            await reader.send(
                {"type": "approval_response", "id": approval["id"], "decision": "once"}
            )
            await reader.until("turn_end")
            await writer.send({"type": "user", "text": "hello"})
            await writer.until("turn_end")
            assert "slow walks" not in clients[0].messages[-1][0].content

            await reader.send({"type": "user", "text": "check today's news"})
            search = (await reader.until("approval"))[-1]
            assert "public details" in str(search) and "test-search-only" not in str(
                search
            )
            await reader.send(
                {"type": "approval_response", "id": search["id"], "decision": "deny"}
            )
            frames = await reader.until("turn_end")
            assert any(f["type"] == "tool_result" and not f["ok"] for f in frames)
