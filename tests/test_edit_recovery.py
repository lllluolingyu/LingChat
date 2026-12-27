"""A rejected edit must leave both the native transcript and its viewer usable."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from lingcore.sessions import SessionStore

from agentgui.catalog import Catalog, ModelEntry
from agentgui.server import create_app as create_gui
from lingchat.server import create_app as create_legacy
from tests.agentgui_fakes.llm import FakeLLM
from tests.agentgui_fakes.socket import Socket


@pytest.mark.parametrize("gui", [False, True], ids=["lingchat", "agentgui"])
@pytest.mark.parametrize("seq", [0, 2], ids=["first", "middle"])
async def test_failed_rebuild_preserves_chat_and_allows_retry(
    gui: bool, seq: int, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    profile = tmp_path / "config.yaml"
    profile.write_text("name: test\nllm: {select: fast, options: [fast]}\ntools: []\n")
    models = tmp_path / "models"
    models.mkdir()
    definition = models / "fast.yaml"
    original = "model: original\neffort: {select: low, options: [low, high]}\n"
    definition.write_text(original)
    clients: list[Provider] = []

    class Provider(FakeLLM):
        def __init__(self, **kwargs: Any) -> None:
            self.model = kwargs["model"]
            self.sampling = kwargs["sampling"]
            self.closed = 0
            super().__init__([{"text": "answer"} for _ in range(5)])
            clients.append(self)

        async def aclose(self) -> None:
            self.closed += 1

    monkeypatch.setattr("lingcore.llm.LLMClient", Provider)
    if gui:
        entry = ModelEntry("one", "One", "lingcore", options={"profile": str(profile)})
        app = create_gui(
            catalog=Catalog([entry]),
            store_path=tmp_path / "gui.db",
            auth_token="secret",
        )
        sid = app.state.store.create(entry, str(tmp_path)).id
    else:
        app = create_legacy(profile, auth_token="secret")
        sid = uuid4().hex

    async with app.router.lifespan_context(app):
        async with Socket(app, sid) as ws:
            await ws.recv()
            runtime = app.state.sessions[sid]
            backend = runtime.backend if gui else runtime
            previous = backend.agent
            native_id = previous.context.session_id
            await ws.send({"type": "select_model", "name": "fast", "effort": "high"})
            assert (await ws.recv())["picker"]["effort"] == "high"
            for question in ("first", "middle", "last"):
                await ws.send({"type": "user", "text": question})
                await ws.until("turn_end")
                await asyncio.sleep(0)

            def snapshot() -> tuple[Any, ...]:
                with SessionStore(tmp_path / "sessions.db") as store:
                    return (
                        store.get(native_id),
                        store.message_records(native_id),
                        store.events(native_id),
                        store.model_selection(native_id),
                        runtime.history(),
                    )

            before = snapshot()
            assert len(before[1]) == 6 and len(before[2]) == 3
            edit = {"type": "edit", "seq": seq, "text": "revised"}
            for invalid in ({"text": None}, {"text": "   "}, {"seq": seq + 1}):
                await ws.send(edit | invalid)
                assert (await ws.recv())["type"] == "edit_rejected"
                await asyncio.sleep(0)
                assert snapshot() == before

            definition.write_text(original.replace("original", "changed"))
            await ws.send(edit)
            rejected = await ws.recv()
            assert rejected["type"] == "edit_rejected"
            assert "model settings" in rejected["message"]
            assert str(tmp_path) not in rejected["message"]
            await asyncio.sleep(0)
            assert snapshot() == before
            assert backend.agent is previous
            assert not runtime.busy and runtime.channel.history is None
            assert (runtime.idle if gui else runtime._idle).is_set()
            assert len(clients) == 1 and not clients[0].closed
            assert len(clients[0].messages) == 3

            # The original lease still accepts a normal turn on the same socket.
            await ws.send({"type": "user", "text": "still here"})
            frames = await ws.until("turn_end")
            assert any(frame["type"] == "final" for frame in frames)
            assert len(snapshot()[1]) == 8
            await asyncio.sleep(0)

            definition.write_text(original)
            await ws.send(edit)
            frames = await ws.until("turn_end")
            assert frames[0]["type"] == "edit_accepted"
            assert sum(f["type"] == "final" for f in frames) == 1
            assert backend.agent.current_model.effort == "high"
            assert [c.closed for c in clients] == [1, 0]
            assert len(clients[1].messages) == 1
            after = snapshot()
            assert after[1][:seq] == before[1][:seq]
            assert [m.message.content for m in after[1][seq:]] == ["revised", "answer"]
            assert after[3] == before[3]
    assert [c.closed for c in clients] == [1, 1]


async def test_display_cache_write_cannot_reject_a_committed_edit(
    app_factory: Callable[..., Any],
) -> None:
    gate = asyncio.Event()
    app, rec, _ = app_factory([{"text": "first"}, {"text": "second"}, {"wait": gate}])
    store = app.state.store
    async with Socket(app, rec.id) as ws:
        await ws.recv()
        for text in ("keep", "original"):
            await ws.send({"type": "user", "text": text})
            await ws.until("turn_end")
        keep = {"type": "notice", "text": "earlier"}
        discard = {"type": "error", "message": "old error"}
        store.append_frame(rec.id, 0, keep)
        store.append_frame(rec.id, 2, discard)
        store.db.execute("PRAGMA query_only = ON")
        try:
            await ws.send({"type": "edit", "seq": 2, "text": "new"})
            assert (await ws.recv())["type"] == "edit_accepted"
            assert (await ws.recv())["type"] == "text"
            running = app.state.sessions[rec.id].channel.history["turns"]
            assert running[-1]["frames"][0]["text"] == "new"
            assert discard not in running[-1]["frames"]
            async with AsyncClient(
                transport=ASGITransport(app=app), base_url="http://test"
            ) as client:
                response = await client.get(
                    f"/api/sessions/{rec.id}", headers={"X-AgentGUI-Token": "secret"}
                )
            assert response.json()["turns"] == running
        finally:
            store.db.execute("PRAGMA query_only = OFF")
            gate.set()
        await ws.until("turn_end")
        saved = store.turns(rec.id)
        assert keep in saved[0]["frames"]
        assert saved[2]["frames"][0]["text"] == "new"
        assert discard not in saved[2]["frames"]
