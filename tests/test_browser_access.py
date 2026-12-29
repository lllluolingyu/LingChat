"""Exercise both real ASGI gates without starting a network server."""

from __future__ import annotations

from pathlib import Path

import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from agentgui.backends.lingcore_backend import LingCoreBackend
from agentgui.catalog import Catalog, ModelEntry
from agentgui.server import create_app as gui
from lingchat.server import create_app
from tests.agentgui_fakes.llm import FakeLLM


@pytest.mark.parametrize("agentgui", [True, False])
def test_header_only_login_origin_one_use_and_session_binding(
    tmp_path: Path, agentgui: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    profile = tmp_path / "config.yaml"
    profile.write_text(
        f"name: test\nworkspace: {tmp_path}\nllm:\n  model: offline\ntools: []\n"
    )
    token = "local-reusable-marker"
    if agentgui:
        entry = ModelEntry(
            "test", "Test", "lingcore", options={"profile": str(profile)}
        )
        app = gui(
            catalog=Catalog([entry]),
            store_path=tmp_path / "gui.db",
            auth_token=token,
            backend_factory=lambda _, store, cache: LingCoreBackend(
                store, cache, lambda: FakeLLM([])
            ),
        )
        sid = app.state.store.create(entry, str(tmp_path)).id
        header = "X-AgentGUI-Token"
    else:
        app = create_app(profile, auth_token=token, llm_factory=lambda: FakeLLM([]))
        sid = "f" * 32
        header = "X-LingChat-Token"
    access = app.state.browser_access
    monkeypatch.setattr("sys.stdout.isatty", lambda: True)
    assert access.launch_fragment() == "#token=" + token
    monkeypatch.setattr("sys.stdout.isatty", lambda: False)
    entry_key = access.launch_fragment().removeprefix("#entry=")
    assert token not in entry_key
    bad = {"origin": "https://other.example"}
    with TestClient(app) as client:
        login = {"X-Browser-Entry": entry_key}
        assert (
            client.post("/api/browser-login", headers={**login, **bad}).status_code
            == 401
        )
        response = client.post("/api/browser-login", headers=login)
        assert response.json() == {"token": token}
        assert response.headers["cache-control"] == "no-store"
        assert client.post("/api/browser-login", headers=login).status_code == 401
        request = "/api/ws-ticket?session=" + sid
        auth = {header: token, "origin": "http://testserver"}
        assert client.post(request + "&token=" + token).status_code == 401
        assert client.post(request, headers={**auth, **bad}).status_code == 403
        assert client.get("/api/sessions?token=" + token).status_code == 401
        with (
            pytest.raises(WebSocketDisconnect),
            client.websocket_connect("/ws?token=" + token),
        ):
            pytest.fail("reusable query token accepted")

        def issue() -> list[str]:
            response = client.post(request, headers=auth)
            assert response.headers["cache-control"] == "no-store"
            assert token not in response.text
            return ["lingchat.v2", "ticket." + response.json()["ticket"]]

        url = "/ws?session=" + sid
        wrong = issue()
        with (
            pytest.raises(WebSocketDisconnect),
            client.websocket_connect("/ws", subprotocols=wrong),
        ):
            pytest.fail("wrong session")
        with (
            pytest.raises(WebSocketDisconnect),
            client.websocket_connect(url, subprotocols=wrong),
        ):
            pytest.fail("spent ticket")
        expired = issue()
        access.tickets[expired[1][7:]] = (0, sid)
        with (
            pytest.raises(WebSocketDisconnect),
            client.websocket_connect(url, subprotocols=expired),
        ):
            pytest.fail("expired ticket")
        protocols = issue()
        with (
            pytest.raises(WebSocketDisconnect),
            client.websocket_connect(url, subprotocols=protocols, headers=bad),
        ):
            pytest.fail("foreign origin")
        with client.websocket_connect(
            url, subprotocols=protocols, headers={"origin": "http://testserver"}
        ) as ws:
            assert ws.accepted_subprotocol == "lingchat.v2"
            assert ws.receive_json()["type"] == "hello"
        with (
            pytest.raises(WebSocketDisconnect),
            client.websocket_connect(url, subprotocols=protocols),
        ):
            pytest.fail("ticket reused")
        assert issue() != protocols
