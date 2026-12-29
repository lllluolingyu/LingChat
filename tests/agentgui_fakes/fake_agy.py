#!/usr/bin/env python3
"""A deterministic ACP v1 peer for the AgentGUI WebSocket tests."""

import json
import os
import sys
from pathlib import Path

assert sys.argv[1:] == ["acp", "--sandbox"]
assert "LINGCHAT_PRIVATE_MARKER" not in os.environ
log = Path("agy.jsonl")
sid = "native-agy"
settings = {"mode": "default", "model": "test"}
call = {
    "toolCallId": "tool-1",
    "title": "Edit note",
    "kind": "edit",
    "rawInput": {"path": "note"},
    "content": [{"type": "diff", "path": "note", "oldText": "old", "newText": "new"}],
}


def send(**fields):
    print(json.dumps({"jsonrpc": "2.0", **fields}), flush=True)


def update(event, **fields):
    send(
        method="session/update",
        params={"sessionId": sid, "update": {"sessionUpdate": event, **fields}},
    )


for line in sys.stdin:
    msg = json.loads(line)
    assert msg["jsonrpc"] == "2.0"
    with log.open("a") as file:
        file.write(line)
    ident, method, params = msg.get("id"), msg.get("method"), msg.get("params", {})
    if method == "initialize":
        assert params["protocolVersion"] == 1
        send(
            id=ident,
            result={
                "protocolVersion": 1,
                "agentCapabilities": {
                    "promptCapabilities": {"image": True},
                    "sessionCapabilities": {"resume": {}},
                },
            },
        )
    elif method in {"session/new", "session/resume"}:
        assert params["cwd"] == os.getcwd() and params["mcpServers"] == []
        if method == "session/resume":
            assert params["sessionId"] == sid
        send(id=ident, result={"sessionId": sid} if method == "session/new" else {})
    elif method == "session/set_config_option":
        settings[params["configId"]] = params["value"]
        send(
            id=ident,
            result={
                "configOptions": [
                    {"id": key, "currentValue": value}
                    for key, value in settings.items()
                ]
            },
        )
    elif method == "session/prompt":
        assert params["sessionId"] == sid
        prompt_id = ident
        text = params["prompt"][0]["text"]
        if text == "exit":
            sys.exit(1)
        if text == "fail":
            send(
                id=ident,
                error={
                    "code": -32000,
                    "message": "Authentication required https://private.invalid/?token=PRIVATE",
                },
            )
            continue
        update("agent_thought_chunk", content={"type": "text", "text": "thinking"})
        update("tool_call", **call)
        send(
            id="perm",
            method="session/request_permission",
            params={
                "sessionId": sid,
                "toolCall": call,
                "options": [
                    {"kind": kind, "optionId": key}
                    for kind, key in [
                        ("allow_always", "persist"),
                        ("reject_once", "reject"),
                        ("allow_once", "allow"),
                    ]
                ],
            },
        )
    elif method == "session/cancel":
        send(id=prompt_id, result={"stopReason": "cancelled"})
    elif ident == "perm":
        outcome = msg["result"]["outcome"]
        if outcome["outcome"] == "cancelled":
            continue
        assert outcome["optionId"] in {"allow", "reject"}
        update(
            "tool_call_update",
            toolCallId="tool-1",
            status="completed" if outcome["optionId"] == "allow" else "failed",
        )
        update("usage_update", used=10, size=100)
        for word in ["hel", "lo"]:
            update("agent_message_chunk", content={"type": "text", "text": word})
        send(
            id=prompt_id,
            result={
                "stopReason": "end_turn",
                "usage": {
                    "inputTokens": 10,
                    "outputTokens": 4,
                    "cachedReadTokens": 5,
                    "thoughtTokens": 2,
                },
            },
        )
    else:
        raise AssertionError(msg)
