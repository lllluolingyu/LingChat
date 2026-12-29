"""Daily home, cross-end leases and worker tools through the browser adapters."""

from __future__ import annotations

import asyncio
import json
import sqlite3
import subprocess
import sys
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from lingcore.config import AgentProfile
from lingcore.home.scheduler import Scheduler, context
from lingcore.home.service import home_socket_path
from lingcore.home.state import database
from lingcore.llm import LLMChunk
from lingcore.message import Message, ToolCall
from lingcore.profiles import initialize_profile
from lingcore.sessions import open_store
from starlette.testclient import TestClient

from agentgui.backends.lingcore_backend import LingCoreBackend
from agentgui.catalog import Catalog, ModelEntry
from agentgui.server import create_app as create_gui
from lingchat.server import create_app
from tests.agentgui_fakes.llm import FakeLLM

AUTH = {"X-LingChat-Token": "secret", "X-AgentGUI-Token": "secret"}


def test_home_cli_reports_an_existing_owner(tmp_path):
    root = initialize_profile("daily", destination=tmp_path / "daily")
    with TestClient(create_app(root, host_home=True, auth_token="secret")) as owner:
        result = subprocess.run(
            [sys.executable, "-m", "lingchat", "--home", "-p", str(root)],
            capture_output=True,
            text=True,
            timeout=15,
        )
        assert result.returncode == 2
        assert result.stderr.strip() == (
            "error: failed to start LingChat: a home process already owns this profile"
        )
        assert "http://" not in result.stdout
        assert owner.get("/api/home/inbox", headers=AUTH).status_code == 200


def test_home_cli_runs_reserved_service_in_app_lifespan(tmp_path, monkeypatch, capsys):
    from lingchat.__main__ import main

    root = initialize_profile("daily", destination=tmp_path / "daily")
    marker = home_socket_path(root / ".lingcore/home", create=True)

    def run(app, **kwargs):
        assert not marker.exists()
        with TestClient(app) as client:
            assert marker.is_socket()
            assert (
                client.get(
                    "/api/home/inbox",
                    headers={"X-LingChat-Token": app.state.auth_token},
                ).status_code
                == 200
            )
        assert not marker.exists()

    monkeypatch.setattr("lingchat.__main__.uvicorn.run", run)
    assert main(["--home", "-p", str(root)]) == 0
    assert "LingChat: open http://" in capsys.readouterr().out


@pytest.mark.parametrize("failure", ["corrupt", "locked"])
def test_both_inboxes_report_unavailable_daily_database(tmp_path, failure, monkeypatch):
    # The held lock never clears, so do not wait out the production busy timeout.
    monkeypatch.setattr("lingcore.home.state.BUSY_TIMEOUT", 0.05)
    root = initialize_profile("daily", destination=tmp_path / "daily")
    profile = AgentProfile.load(root)
    with database(context(profile)) as db:
        path = Path(db.execute("PRAGMA database_list").fetchone()[2])
    entry = ModelEntry("daily", "Daily", "lingcore", options={"profile": str(root)})
    gui = create_gui(
        catalog=Catalog([entry]), store_path=tmp_path / "gui.db", auth_token="secret"
    )
    profile.workspace_path().mkdir(exist_ok=True)
    sid = gui.state.store.create(entry, str(profile.workspace_path())).id
    if failure == "corrupt":
        path.write_bytes(b"corrupt database")
    with closing(sqlite3.connect(path)) as holder:
        if failure == "locked":
            holder.execute("PRAGMA locking_mode=EXCLUSIVE")
            holder.execute("BEGIN EXCLUSIVE")
        for app, url in [
            (create_app(root, auth_token="secret"), "/api/home/inbox"),
            (gui, f"/api/sessions/{sid}/home/inbox"),
        ]:
            with TestClient(app) as client:
                assert client.get(url).status_code == 401
                response = client.get(url, headers=AUTH)
                assert response.status_code == 409
                expected = "not a database" if failure == "corrupt" else "locked"
                assert expected in response.json()["detail"]


def test_lingchat_owns_home_and_serves_local_notifications(tmp_path):
    root = initialize_profile("daily", destination=tmp_path / ("long-profile-" * 8))
    fired = datetime.now(timezone.utc) - timedelta(seconds=1)
    (root / "calendar.ics").write_text(
        "BEGIN:VCALENDAR\nVERSION:2.0\nBEGIN:VEVENT\nUID:train\nSUMMARY:Train\n"
        f"DTSTART:{fired:%Y%m%dT%H%M%SZ}\nDURATION:PT1H\n"
        "BEGIN:VALARM\nACTION:DISPLAY\nTRIGGER:PT0S\nEND:VALARM\nEND:VEVENT\nEND:VCALENDAR\n"
    )
    app = create_app(root, host_home=True, auth_token="secret")
    with TestClient(app) as client:
        marker = home_socket_path(root / ".lingcore/home")
        assert marker.is_socket()
        assert client.get("/api/home/inbox").status_code == 401

        async def wait_for_alarm():
            async with asyncio.timeout(4):
                while True:
                    response = await asyncio.to_thread(
                        client.get, "/api/home/inbox", headers=AUTH
                    )
                    rows = response.json()["notifications"]
                    if rows:
                        return rows
                    await asyncio.sleep(0.025)

        rows = asyncio.run(wait_for_alarm())
        assert len(rows) == 1 and "Train" in rows[0]["body"]
    assert not marker.exists()


def test_external_session_can_be_forked_in_both_browsers(tmp_path):
    root = initialize_profile("daily", destination=tmp_path / "daily")
    profile = AgentProfile.load(root)
    store, _ = open_store(profile)
    from lingcore.sessions import new_session_id

    sid = new_session_id()
    store.append(sid, Message(role="user", content="trip"))
    store.append(sid, Message(role="assistant", content="Booked"))
    lease = store.acquire_session(sid)
    try:
        with TestClient(
            create_app(root, auth_token="secret", llm_factory=lambda: FakeLLM([]))
        ) as client:
            with client.websocket_connect(headers=AUTH, url=f"/ws?session={sid}") as ws:
                assert ws.receive_json() == {
                    "type": "session_busy",
                    "session": sid,
                    "external": True,
                }
            url = f"/api/sessions/{sid}"
            assert client.delete(url, headers=AUTH).status_code == 409
            assert (
                client.patch(url, headers=AUTH, json={"title": "new"}).status_code
                == 409
            )
            fork = client.post(url + "/fork", headers=AUTH, json={}).json()
            with client.websocket_connect(
                headers=AUTH, url=f"/ws?session={fork['id']}"
            ) as ws:
                setup = ws.receive_json()
                assert setup["type"] == "model_setup" and setup["requires_consent"]
                assert len(setup["choices"]) == 1
                choice = setup["choices"][0]
                assert choice["backend"] == "injected" and choice["status"] == "ready"
                assert "trip" not in json.dumps(setup)
                ws.send_json(
                    {
                        "type": "select_model",
                        "name": choice["name"],
                        "confirm_history": True,
                    }
                )
                assert ws.receive_json()["history"]["messages"][0]["text"] == "trip"
        entry = ModelEntry("daily", "Daily", "lingcore", options={"profile": str(root)})
        app = create_gui(
            catalog=Catalog([entry]),
            store_path=tmp_path / "gui.db",
            auth_token="secret",
            backend_factory=lambda _, store, cache: LingCoreBackend(
                store, cache, lambda: FakeLLM([])
            ),
        )
        with TestClient(app) as client:
            profile.workspace_path().mkdir(exist_ok=True)
            path = "/api/home/sessions?model_id=daily"
            assert client.get(path).status_code == 401
            assert sid in {
                s["id"] for s in client.get(path, headers=AUTH).json()["sessions"]
            }
            imported = client.post(
                "/api/sessions",
                headers=AUTH,
                json={
                    "model_id": "daily",
                    "workspace": str(profile.workspace_path()),
                    "fork_native_id": sid,
                },
            )
            assert imported.status_code == 200
            assert store.get(imported.json()["native_id"]).fork.parent_session_id == sid
            rec = app.state.store.create(
                entry, str(profile.workspace_path()), native_id=sid
            )
            with client.websocket_connect(
                headers=AUTH, url=f"/ws?session={rec.id}"
            ) as ws:
                assert ws.receive_json()["external"]
            response = client.post(
                f"/api/sessions/{rec.id}/fork", headers=AUTH, json={}
            )
            assert response.status_code == 200 and response.json()["native_id"] != sid
    finally:
        store.release_session(lease)
        store.close()


def test_agentgui_daily_ask_tools_workspace_and_scoped_inbox(tmp_path):
    root = initialize_profile("daily", destination=tmp_path / "daily")
    profile = AgentProfile.load(root)
    entry = ModelEntry("daily", "Daily", "lingcore", options={"profile": str(root)})
    expires = (datetime.now(timezone.utc).date() + timedelta(days=3)).isoformat()
    fake = FakeLLM(
        [
            {
                "tool_calls": [
                    ToolCall(
                        id="t",
                        name="task_update",
                        arguments={"action": "add", "title": "Book train"},
                    )
                ]
            },
            {"text": "done"},
            {
                "tool_calls": [
                    ToolCall(
                        id="s",
                        name="schedule",
                        arguments={
                            "action": "create",
                            "condition": {"file": "notes.txt", "expires": expires},
                        },
                    )
                ]
            },
            {"text": "done"},
            {
                "tool_calls": [
                    ToolCall(
                        id="m",
                        name="memory",
                        arguments={
                            "action": "remember",
                            "key": "Train",
                            "content": "Window seat",
                        },
                    )
                ]
            },
            {"text": "saved"},
        ]
    )
    app = create_gui(
        catalog=Catalog([entry]),
        store_path=tmp_path / "gui.db",
        auth_token="secret",
        backend_factory=lambda rec, store, cache: LingCoreBackend(
            store, cache, lambda: fake
        ),
    )
    with TestClient(app) as client:
        models = client.get("/api/models?live=false", headers=AUTH).json()
        workspace = models["models"][0]["home_workspace"]
        assert Path(workspace) == root / "workspace"
        rec = client.post(
            "/api/sessions",
            headers=AUTH,
            json={"model_id": "daily", "workspace": workspace},
        ).json()
        url = f"/api/sessions/{rec['id']}/home/inbox"
        assert client.get(url).status_code == 401
        with client.websocket_connect(
            headers=AUTH, url=f"/ws?session={rec['id']}"
        ) as ws:
            assert ws.receive_json()["home_inbox"]
            for request, decision in [
                ("save task", "deny"),
                ("watch notes", "once"),
                ("remember my seat", "once"),
            ]:
                ws.send_json({"type": "user", "text": request})
                while (frame := ws.receive_json())["type"] != "approval":
                    assert frame["type"] not in {"turn_end", "error"}
                assert frame["options"] == ["once", "deny"]
                if request == "watch notes":
                    assert (
                        "notes.txt" in frame["detail"] and workspace in frame["detail"]
                    )
                ws.send_json(
                    {
                        "type": "approval_response",
                        "id": frame["id"],
                        "decision": decision,
                    }
                )
                while ws.receive_json()["type"] != "turn_end":
                    pass
        assert "Window seat" in (root / "memory.md").read_text()
        with database(context(profile)) as db:
            assert not db.execute("SELECT 1 FROM tasks").fetchone()
            assert db.execute("SELECT kind FROM schedules").fetchone()[0] == "condition"

        async def no_network(*args):
            raise AssertionError("local notifications must stay local")

        scheduler = Scheduler(profile, no_network)
        asyncio.run(scheduler.tick())
        (Path(workspace) / "notes.txt").write_text("changed")
        asyncio.run(scheduler.tick())
        rows = client.get(url, headers=AUTH).json()["notifications"]
        assert len(rows) == 1 and "notes.txt" in rows[0]["body"]


@pytest.mark.parametrize("gui", [False, True], ids=["lingchat", "agentgui-ask"])
def test_spawn_and_wait_through_browser_with_narrow_worker_role(tmp_path, gui):
    (tmp_path / "config.yaml").write_text(
        "llm: {model: fake}\ntools: [spawn_agent, wait_agent, interrupt_agent, read_file, write_file]\n"
    )
    (tmp_path / "roles").mkdir()
    (tmp_path / "roles" / "explorer.yaml").write_text(
        "tools: [read_file, write_file]\n"
    )

    class Parent:
        async def stream(self, messages, tools=None):
            if messages[-1].role == "user":
                call = ToolCall(
                    id="spawn",
                    name="spawn_agent",
                    arguments={"agent_type": "explorer", "message": "inspect"},
                )
                if not gui:
                    call.arguments["tools"] = ["read_file"]
            elif messages[-1].name == "spawn_agent":
                aid = json.loads(messages[-1].content)["agent_id"]
                call = ToolCall(
                    id="wait", name="wait_agent", arguments={"agent_ids": [aid]}
                )
            else:
                yield LLMChunk(text_delta="finished", finish_reason="stop")
                return
            yield LLMChunk(tool_calls=[call], finish_reason="tool_calls")

    class Child:
        async def stream(self, messages, tools=None):
            assert {s["function"]["name"] for s in tools} == {
                "read_file",
                "submit_result",
            }
            yield LLMChunk(text_delta="found it", finish_reason="stop")

    entry = ModelEntry(
        "coding", "Coding", "lingcore", options={"profile": str(tmp_path)}
    )
    if gui:
        app = create_gui(
            catalog=Catalog([entry]),
            store_path=tmp_path / "gui.db",
            auth_token="secret",
            backend_factory=lambda _, store, cache: LingCoreBackend(
                store, cache, Parent
            ),
        )
        sid = app.state.store.create(entry, str(tmp_path)).id
        url = f"/ws?session={sid}"
    else:
        app = create_app(tmp_path, auth_token="secret", llm_factory=Parent)
        url = "/ws"
    with TestClient(app) as client, client.websocket_connect(url, headers=AUTH) as ws:
        hello = ws.receive_json()
        runtime = app.state.sessions[hello["session"]]
        agent = runtime.backend.agent if gui else runtime.agent
        agent.tool_ctx.delegation.llm_factory = lambda *_: Child()
        ws.send_json({"type": "user", "text": "inspect"})
        results = []
        while (frame := ws.receive_json())["type"] != "turn_end":
            if frame["type"] == "tool_result":
                results.append(frame)
            assert frame["type"] not in {"approval", "confirm", "error"}
        assert [r["name"] for r in results] == ["spawn_agent", "wait_agent"]
        assert all(r["ok"] for r in results) and "found it" in results[1]["content"]


@pytest.mark.parametrize("gui", [False, True])
def test_home_read_clear_and_socket_update(tmp_path, gui):
    root = initialize_profile("daily", destination=tmp_path / "daily")
    profile = AgentProfile.load(root)
    profile.workspace_path().mkdir(exist_ok=True)
    if gui:
        entry = ModelEntry("daily", "Daily", "lingcore", options={"profile": str(root)})
        app = create_gui(
            catalog=Catalog([entry]),
            store_path=tmp_path / "gui.db",
            auth_token="secret",
            backend_factory=lambda _, store, cache: LingCoreBackend(
                store, cache, lambda: FakeLLM([])
            ),
        )
        sid = app.state.store.create(entry, str(profile.workspace_path())).id
        url = f"/api/sessions/{sid}/home/inbox"
        socket_url = f"/ws?session={sid}"
    else:
        app = create_app(root, auth_token="secret", llm_factory=lambda: FakeLLM([]))
        url = "/api/home/inbox"
        socket_url = "/ws"
    with (
        TestClient(app) as client,
        client.websocket_connect(socket_url, headers=AUTH) as ws,
    ):
        assert ws.receive_json()["type"] == "hello"
        with database(context(profile)) as db:
            db.executemany(
                "INSERT INTO outbox VALUES(?,?,'text',?,0,1)",
                [
                    ("one", "local", "New notification"),
                    ("two", "telegram:11", "External"),
                ],
            )
        assert ws.receive_json() == {"type": "home_inbox", "unread": 1}
        assert client.post(url, json={"action": "clear"}).status_code == 401
        client.headers.update(AUTH)
        page = client.get(url).json()
        assert len(page["notifications"]) == page["unread"] == 1
        assert page["notifications"][0]["body"] == "New notification"
        ident = page["notifications"][0]["id"]
        updated = client.post(url, json={"action": "read", "id": ident}).json()
        assert updated["unread"] == 0 and updated["notifications"][0]["read_at"]
        assert client.post(url, json={"action": "clear"}).json()["notifications"] == []
        with database(context(profile)) as db:
            assert db.execute("SELECT count(*) FROM outbox").fetchone()[0] == 2


def test_inbox_core_read_only_api_and_unauthenticated_hello(tmp_path, monkeypatch):
    from lingcore.home import state

    root = initialize_profile("daily", destination=tmp_path / "daily")
    profile = AgentProfile.load(root)
    profile.workspace_path().mkdir(exist_ok=True)
    with TestClient(
        create_app(root, require_auth=False, llm_factory=lambda: FakeLLM([]))
    ) as client:
        with client.websocket_connect("/ws") as ws:
            assert ws.receive_json()["home_inbox"] is False
        assert client.get("/api/home/inbox").status_code == 403
    monkeypatch.delattr(state, "inbox_page")
    monkeypatch.delattr(state, "inbox_status")
    monkeypatch.setattr(
        state, "local_inbox", lambda ctx: [{"body": "note", "created": 1}]
    )
    with TestClient(
        create_app(root, auth_token="secret", llm_factory=lambda: FakeLLM([]))
    ) as client:
        client.headers.update(AUTH)
        url = "/api/home/inbox"
        assert client.get(url).json() == {
            "notifications": [{"body": "note", "created": 1}]
        }
        assert client.post(url, json={"action": "clear"}).status_code == 409
