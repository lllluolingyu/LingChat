"""Turn steering through both ASGI hosts and a paired phone."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest
from lingcore.message import ToolCall
from lingcore.tools import Tool

from tests.agentgui_fakes.llm import FakeLLM
from tests.agentgui_fakes.socket import Socket
from tests.test_auth import _drain_until
from tests.test_live_sessions import live_app as live_app
from tests.test_live_sessions import runtime_agent, wait_until
from tests.test_mobile import WS, client, pair

FIRST = {"type": "user", "client_id": "initial", "text": "question"}
STEER = {
    "type": "steer",
    "client_id": "direction",
    "turn_id": "initial",
    "text": "focus on the summary",
}


async def test_steer_cuts_off_only_the_incomplete_reply(live_app: Any) -> None:
    app, make_session, fake, gui = live_app([{"wait": True}, {"text": "new answer"}])
    sid = make_session()
    async with app.router.lifespan_context(app):
        async with Socket(app, sid) as ws:
            assert (await ws.recv())["can_steer"]
            await ws.send(FIRST)
            await ws.until("text")
            for change in [
                {"turn_id": "earlier"},
                {"text": " "},
                {"client_id": "!"},
                {"text": "/compact"},
                {"text": "/status"},
                {"text": "x" * 30001},
                {"approved": True},
                {"attachments": []},
            ]:
                await ws.send({**STEER, **change})
                assert (await ws.recv())["type"] == "steer_rejected"
            await ws.send(STEER)
            frames = await ws.until("turn_end")
            kinds = [f["type"] for f in frames]
            assert kinds[0] == "steer_queued"
            assert next(f for f in frames if f["type"] == "cancelled")["steered"]
            assert (
                kinds.index("cancelled")
                < kinds.index("steer_started")
                < kinds.index("final")
            )
            assert frames[-1]["last_client_id"] == "direction"
            await ws.send(STEER)
            assert (await ws.recv())["type"] == "steer_received"
        assert len(fake.messages) == 2
        agent = runtime_agent(app.state.sessions[sid], gui)
        assert [m.content for m in agent.context.messages] == [
            "question",
            "focus on the summary",
            "new answer",
        ]
        async with Socket(app, sid) as ws:
            hello = await ws.recv()
            assert not hello["running"] and "direction" in hello["recent_client_ids"]
            assert "working" not in str(hello["history"])
            assert "new answer" in str(hello["history"])
            assert "focus on the summary" in str(hello["history"])


@pytest.mark.parametrize("stop", [True, False])
async def test_running_tool_survives_steer_and_queue_survives_reconnect(
    live_app: Any, monkeypatch: pytest.MonkeyPatch, stop: bool
) -> None:
    started = asyncio.Event()
    finish = asyncio.Event()
    finished = asyncio.Event()

    async def run(self: Tool, *args: Any) -> str:
        started.set()
        await finish.wait()
        finished.set()
        return "complete result"

    monkeypatch.setattr(Tool, "run", run)
    action = ToolCall(id="tool", name="run_shell", arguments={"command": "example"})
    app, make_session, fake, gui = live_app(
        [{"tool_calls": [action]}, {"text": "followed"}]
    )
    sid = make_session()
    async with app.router.lifespan_context(app):
        async with Socket(app, sid) as ws:
            await ws.recv()
            await ws.send(FIRST)
            await ws.until("tool_call")
            await asyncio.wait_for(started.wait(), 3)
            await ws.send(STEER)
            queued = await ws.recv()
            assert queued["type"] == "steer_queued"
            await ws.send(STEER)
            assert await ws.recv() == queued
            await ws.send({**STEER, "client_id": "later"})
            assert (await ws.recv())["type"] == "steer_rejected"
        runtime = app.state.sessions[sid]
        assert runtime.busy
        async with Socket(app, sid) as ws:
            hello = await ws.recv()
            assert hello["queued_steer"]["text"] == STEER["text"]
            assert hello["running"] and hello["turn_id"] == "initial"
            assert "focus on" not in str(hello["history"])
            if stop:
                await ws.send({"type": "stop"})
            else:
                finish.set()
            frames = await ws.until("turn_end")
            assert "queued_steer" not in frames[-1]
            await wait_until(lambda: not runtime.busy)
            agent = runtime_agent(runtime, gui)
            if stop:
                draft = next(f for f in frames if f["type"] == "steer_returned")
                assert (
                    draft["text"] == STEER["text"] and draft["client_id"] == "direction"
                )
                assert all(f["type"] != "steer_started" for f in frames)
                assert not finished.is_set()
                assert [m.content for m in agent.context.messages] == ["question"]
                assert len(fake.messages) == 1
                await ws.send(
                    {"type": "user", "text": "after stop", "client_id": "again"}
                )
                assert any(f["type"] == "final" for f in await ws.until("turn_end"))
            else:
                assert finished.is_set() and len(fake.messages) == 2
                sent = fake.messages[1]
                result = next(i for i, m in enumerate(sent) if m.role == "tool")
                assert sent[result].content == "complete result"
                assert sent[result - 1].tool_calls[0].id == sent[result].tool_call_id
                assert sent[result + 1].content == STEER["text"]
                snapshot = next(f for f in frames if f["type"] == "steer_started")
                assert "complete result" in str(snapshot["history"])


async def test_steer_does_not_answer_an_approval(live_app: Any) -> None:
    action = ToolCall(id="tool", name="run_shell", arguments={"command": "example"})
    app, make_session, fake, gui = live_app(
        [{"tool_calls": [action]}, {"text": "declined"}]
    )
    sid = make_session()
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        await ws.recv()
        await ws.send(FIRST)
        request = (await ws.until("approval" if gui else "confirm"))[-1]
        await ws.send(STEER)
        assert (await ws.recv())["type"] == "steer_rejected"
        assert len(fake.messages) == 1
        await ws.send(
            {"type": "approval_response", "id": request["id"], "decision": "deny"}
            if gui
            else {"type": "confirm_response", "id": request["id"], "approved": False}
        )
        frames = await ws.until("turn_end")
        assert any(f["type"] == "tool_result" and not f["ok"] for f in frames)
        assert all(f["type"] != "steer_started" for f in frames)


def test_phone_steers_and_receives_only_display_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("tests.test_mobile.FakeLLM", FakeLLM)
    with client(tmp_path, turns=[{"wait": True}, {"text": "ready"}]) as c:
        _, phone = pair(c)
        with c.websocket_connect(WS, headers=phone) as ws:
            assert ws.receive_json()["can_steer"] is True
            ws.send_json(FIRST)
            _drain_until(ws, "text")
            ws.send_json({**STEER, "scope": "session"})
            assert ws.receive_json()["type"] == "steer_rejected"
            ws.send_json(STEER)
            frames = _drain_until(ws, "turn_end")
            assert frames[0]["type"] == "steer_queued"
            handoff = next(f for f in frames if f["type"] == "steer_started")
            history = handoff["history"]
            assert "events" not in history and "turns" not in history
            assert str(tmp_path) not in str(handoff)
            assert [m["text"] for m in history["messages"]] == [
                FIRST["text"],
                STEER["text"],
            ]
            assert frames[-1]["last_client_id"] == STEER["client_id"]


async def test_regenerated_turn_has_a_new_steering_target(live_app: Any) -> None:
    app, make_session, fake, _ = live_app(
        [{"text": "previous answer"}, {"wait": True}, {"text": "updated answer"}]
    )
    sid = make_session()
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        await ws.recv()
        await ws.send(FIRST)
        await ws.until("turn_end")
        await wait_until(lambda: not app.state.sessions[sid].busy)
        await ws.send({"type": "edit", "seq": 0, "text": "edited question"})
        edit = (await ws.until("edit_accepted"))[-1]
        await ws.until("text")
        assert edit["turn_id"] and edit["turn_id"] != FIRST["client_id"]
        await ws.send(STEER)
        assert (await ws.recv())["type"] == "steer_rejected"
        await ws.send({**STEER, "turn_id": edit["turn_id"]})
        assert any(f["type"] == "steer_started" for f in await ws.until("turn_end"))
        assert [m.content for m in fake.messages[-1] if m.role == "user"] == [
            "edited question",
            STEER["text"],
        ]


async def test_shutdown_with_a_queued_instruction_never_starts_it(
    live_app: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    entered = asyncio.Event()
    exited = asyncio.Event()

    async def blocked(self: Tool, *args: Any) -> str:
        entered.set()
        try:
            await asyncio.Event().wait()
            return "unreachable"
        finally:
            exited.set()

    monkeypatch.setattr(Tool, "run", blocked)
    action = ToolCall(id="tool", name="run_shell", arguments={"command": "example"})
    app, make_session, fake, gui = live_app([{"tool_calls": [action]}])
    sid = make_session()
    async with app.router.lifespan_context(app):
        async with Socket(app, sid) as ws:
            await ws.recv()
            await ws.send(FIRST)
            await ws.until("tool_call")
            await asyncio.wait_for(entered.wait(), 3)
            await ws.send(STEER)
            assert (await ws.recv())["type"] == "steer_queued"
        runtime = app.state.sessions[sid]
        agent = runtime_agent(runtime, gui)
        assert runtime.busy
    assert exited.is_set() and len(fake.messages) == 1
    assert not agent.turn_pending_finalization
    assert runtime.channel.steering.queued is None
    assert not runtime.busy


@pytest.mark.parametrize("rejected", [True, False])
async def test_steering_during_input_checks_respects_both_admissions(
    live_app: Any, monkeypatch: pytest.MonkeyPatch, rejected: bool
) -> None:
    entered = asyncio.Event()
    resume = asyncio.Event()
    checked: list[str] = []

    async def check(text: str) -> str:
        checked.append(text)
        if text == FIRST["text"]:
            entered.set()
            await resume.wait()
            if rejected:
                raise ValueError("blocked by the input policy")
        return text

    app, make_session, fake, gui = live_app([{"text": "complete"}])
    sid = make_session()
    async with app.router.lifespan_context(app), Socket(app, sid) as ws:
        await ws.recv()
        runtime = app.state.sessions[sid]
        agent = runtime_agent(runtime, gui)
        monkeypatch.setattr(agent.guardrail, "pre_input", check)
        await ws.send(FIRST)
        await ws.until("delivery")
        await asyncio.wait_for(entered.wait(), 3)
        await ws.send(STEER)
        assert (await ws.recv())["type"] == "steer_queued"
        resume.set()
        frames = await ws.until("turn_end")
        if rejected:
            assert checked == [FIRST["text"]] and not fake.messages
            assert any(f["type"] == "error" for f in frames)
            assert any(f["type"] == "steer_returned" for f in frames)
            assert all(f["type"] != "steer_started" for f in frames)
        else:
            assert checked == [FIRST["text"], STEER["text"]]
            assert len(fake.messages) == 1
            assert any(f["type"] == "steer_started" for f in frames)
        await wait_until(lambda: not runtime.busy)
        assert not agent.turn_pending_finalization


def test_phone_steer_cannot_reuse_desktop_grant_after_reattach(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import threading

    from tests.test_auth import _write_profile
    from tests.test_mobile import OWNER

    started, finish = threading.Event(), threading.Event()
    original = Tool.run

    async def gated(self: Tool, args: Any, ctx: Any) -> Any:
        if getattr(args, "command", None) == "wait here":
            started.set()
            assert await asyncio.to_thread(finish.wait, 5)
            return "finished"
        return await original(self, args, ctx)

    monkeypatch.setattr(Tool, "run", gated)

    def shell(cid: str, cmd: str) -> dict[str, Any]:
        return {
            "tool_calls": [
                ToolCall(id=cid, name="run_shell", arguments={"command": cmd})
            ]
        }

    turns = [
        shell("first", "echo approved"),
        {"text": "ready"},
        shell("wait", "wait here"),
        shell("queued", "echo approved"),
        {"text": "done"},
    ]
    with client(tmp_path, _write_profile(tmp_path, ["run_shell"]), turns=turns) as c:
        _, phone = pair(c)
        with c.websocket_connect("/ws", headers=OWNER) as ws:
            sid = ws.receive_json()["session"]
            ws.send_json({"type": "user", "text": "run"})
            ask = _drain_until(ws, "confirm")[-1]
            ws.send_json(
                {
                    "type": "confirm_response",
                    "id": ask["id"],
                    "approved": True,
                    "scope": "session",
                }
            )
            _drain_until(ws, "turn_end")
        query = "?session=" + sid
        with c.websocket_connect(WS + query, headers=phone) as ws:
            ws.receive_json()
            ws.send_json(FIRST)
            assert started.wait(3)
            ws.send_json(STEER)
            _drain_until(ws, "steer_queued")
        with c.websocket_connect("/ws" + query, headers=OWNER) as ws:
            hello = ws.receive_json()
            assert hello["queued_steer"]["client_id"] == "direction"
            assert hello["command_grants"] == 1
            finish.set()
            while True:
                frame = ws.receive_json()
                assert frame["type"] not in {"turn_end", "error"}
                if frame["type"] == "confirm":
                    break
            assert (
                frame["command"] == "echo approved" and "allowlist_pattern" not in frame
            )
            ws.send_json(
                {"type": "confirm_response", "id": frame["id"], "approved": False}
            )
            _drain_until(ws, "turn_end")
