import json
import os
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

from agentgui.catalog import Catalog
from agentgui.server import create_app
from tests.agentgui_fakes.socket import Socket

FAKE = Path(__file__).parent / "agentgui_fakes/fake_agy.py"
PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6Pb8AAAAASUVORK5CYII="


@pytest.fixture
def agy(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    exe = tmp_path / "agy"
    exe.write_bytes(FAKE.read_bytes())
    exe.chmod(0o755)
    log = tmp_path / "workspace" / "agy.jsonl"
    monkeypatch.setenv("LINGCHAT_PRIVATE_MARKER", "must-not-reach-children")
    monkeypatch.setenv("PATH", str(tmp_path) + os.pathsep + os.environ["PATH"])
    catalog = Catalog.parse(
        '[[model]]\nid="ag"\nbackend="agy"\nnative="picked"', tmp_path
    )

    def app():
        return create_app(
            catalog=catalog, store_path=tmp_path / "gui.db", auth_token="secret"
        )

    return app, workspace, log


@pytest.mark.parametrize(
    ("level", "mode", "answer"),
    [("ask", "default", "deny"), ("edit", "accept-edits", "once")],
)
async def test_agy_websocket_turn_and_resume(agy, level, mode, answer):
    make_app, workspace, log = agy
    app = make_app()
    async with app.router.lifespan_context(app):
        async with AsyncClient(
            transport=ASGITransport(app=app),
            base_url="http://test",
            headers={"X-AgentGUI-Token": "secret"},
        ) as client:
            assert (await client.get("/api/models?live=false")).json()["models"][0][
                "backend"
            ] == "agy"
            rec = (
                await client.post(
                    "/api/sessions",
                    json={
                        "model_id": "ag",
                        "workspace": str(workspace),
                        "autonomy": level,
                    },
                )
            ).json()
        async with Socket(app, rec["id"]) as ws:
            hello = await ws.recv()
            assert hello["backend"] == "agy" and hello["capabilities"]["images"]
            assert not hello["capabilities"]["fork"]
            await ws.send(
                {
                    "type": "user",
                    "text": "hello",
                    "attachments": [
                        {"kind": "image", "media_type": "image/png", "data": PIXEL}
                    ],
                }
            )
            before = await ws.until("approval")
            request = before[-1]
            assert request["options"] == ["once", "deny"]
            assert "-old" in request["diff"] and "+new" in request["diff"]
            await ws.send(
                {"type": "approval_response", "id": request["id"], "decision": answer}
            )
            after = await ws.until("turn_end")
            frames = before + after
            assert sum(f["type"] == "tool_call" for f in frames) == 1
            assert next(f["ok"] for f in frames if f["type"] == "tool_result") == (
                answer == "once"
            )
            assert "".join(f["delta"] for f in after if f["type"] == "text") == "hello"
            usage = next(f for f in after if f["type"] == "usage")
            assert (usage["scope"], usage["context_pct"], usage["cached"]) == (
                "turn",
                10,
                5,
            )
            assert usage["models"][0]["model"] == "picked"
            assert any(f["type"] == "final" for f in after)
    reopened = make_app()
    async with reopened.router.lifespan_context(reopened):
        async with Socket(reopened, rec["id"]) as ws:
            assert (await ws.recv())["backend"] == "agy"
    messages = [json.loads(line) for line in log.read_text().splitlines()]
    settings = [
        m["params"]["value"]
        for m in messages
        if m.get("method") == "session/set_config_option"
    ]
    assert settings == ["picked", mode, "picked", mode]
    assert sum(m.get("method") == "session/new" for m in messages) == 1
    assert any(m.get("method") == "session/resume" for m in messages)
    prompt = next(
        m["params"]["prompt"] for m in messages if m.get("method") == "session/prompt"
    )
    assert prompt[1] == {"type": "image", "data": PIXEL, "mimeType": "image/png"}


async def test_agy_stop_approval_and_recover_after_exit(agy):
    make_app, workspace, log = agy
    app = make_app()
    async with app.router.lifespan_context(app):
        rec = app.state.store.create(app.state.catalog.entries["ag"], str(workspace))
        async with Socket(app, rec.id) as ws:
            await ws.recv()
            await ws.send({"type": "user", "text": "hello"})
            await ws.until("approval")
            await ws.send({"type": "stop"})
            frames = await ws.until("turn_end")
            assert sum(f["type"] == "cancelled" for f in frames) == 1
            for text, error in [
                ("exit", "exited"),
                ("fail", "Authentication required"),
            ]:
                await ws.send({"type": "user", "text": text})
                frames = await ws.until("turn_end")
                assert "PRIVATE" not in json.dumps(frames)
                assert error in next(
                    f["message"] for f in frames if f["type"] == "error"
                )
    messages = [json.loads(line) for line in log.read_text().splitlines()]
    assert any(
        m.get("result") == {"outcome": {"outcome": "cancelled"}} for m in messages
    )
    assert sum(m.get("method") == "session/resume" for m in messages) == 1
