from __future__ import annotations

import time

import pytest
from fastapi import FastAPI, Header, HTTPException
from fastapi.testclient import TestClient
from lingcore.config import AgentProfile
from lingcore.superagent.core.engine import Engine
from lingcore.superagent.core.models import Trigger
from lingcore.superagent.outbox import approval_card
from lingcore.superagent.store import SuperagentStore

from lingchat.superagent import install_panel


@pytest.fixture
def panel(tmp_path):
    profile = AgentProfile.model_validate(
        {
            "llm": {"model": "fake"},
            "tools": ["read_file", "write_file"],
            "superagent": {
                "panel_actor": "operator",
                "sources": {"lark": {"allowlist": ["person", "operator"]}},
                "policy": {"approvers": ["operator"]},
            },
        }
    )
    object.__setattr__(profile, "_source_dir", tmp_path)
    (tmp_path / "roles").mkdir()
    (tmp_path / "roles/executor.yaml").write_text("tools: [read_file, write_file]\n")
    store = SuperagentStore(tmp_path / "superagent.sqlite3")

    def factory(state):
        from lingcore.superagent.authority import publish

        engine = Engine(
            state,
            profile.superagent,
            ceiling=frozenset(profile.tools),
            roles={"executor": frozenset(profile.tools)},
            router_tools=frozenset({"read_file"}),
            constraints_digest="test",
        )
        publish(engine)
        return engine

    trigger = Trigger(
        source="lark",
        external_id="1",
        actor="person",
        thread="thread",
        address={"chat_id": "chat"},
        text="request",
        addressed=True,
        timestamp=time.time(),
    )
    store.transact(factory, lambda e: e.ingest(trigger, time.time()))
    store.transact(
        factory,
        lambda e: e.route(
            "eval-00000001",
            [{"action": "accept", "trigger": "lark:1"}],
            frozenset({"read_file"}),
            time.time(),
        ),
    )
    state = store.read()
    ticket = next(iter(state.tickets.values()))
    effect = next(e for e in state.effects.values() if e.kind == "reply")
    card = approval_card(ticket.id, ["write_file"], ticket.mandate.envelope_digest)
    store.transact(factory, lambda e: e.save_approval_card(effect.id, card))
    app = FastAPI()

    async def auth(x_lingchat_token: str | None = Header(default=None)):
        if x_lingchat_token != "secret":
            raise HTTPException(401)

    install_panel(app, profile, auth, authenticated=True)
    with TestClient(app) as client:
        yield client, store, ticket.id, card
    store.close()


def test_panel_auth_and_bound_actor_prevent_forged_approvals(panel):
    client, store, ticket_id, card = panel
    assert client.get("/api/superagent").status_code == 401
    headers = {"X-LingChat-Token": "secret"}
    snapshot = client.get("/api/superagent", headers=headers).json()
    assert snapshot["tickets"][0]["awaiting_approval"]
    endpoint = f"/api/superagent/tickets/{ticket_id}"
    assert (
        client.post(
            endpoint,
            headers=headers,
            json={"kind": "approve", "token": card["token"], "actor": "spoof"},
        ).status_code
        == 422
    )
    assert (
        client.post(
            endpoint, headers=headers, json={"kind": "approve", "token": "wrong"}
        ).status_code
        == 409
    )
    assert (
        client.post(
            endpoint, headers=headers, json={"kind": "approve", "token": card["token"]}
        ).status_code
        == 200
    )
    assert store.read().tickets[ticket_id].approval.actor == "operator"
    assert (
        client.post(
            endpoint, headers=headers, json={"kind": "approve", "token": card["token"]}
        ).status_code
        == 409
    )
