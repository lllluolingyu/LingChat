"""Synthetic saved turns for both desktop browser smoke checks."""

from __future__ import annotations

from typing import Any


def history(gui: bool) -> dict[str, Any]:
    messages = []
    turns = []
    for index in range(20):
        seq = index * 3
        text = f"Question {index}\n" + "line\n" * 4
        answer = f"Answer {index}\n" + "more detail\n" * 8
        messages.extend(
            [
                {"seq": seq, "role": "user", "text": text},
                {
                    "seq": seq + 1,
                    "role": "assistant",
                    "text": answer,
                    "tool_calls": [
                        {
                            "id": f"tool-{index}",
                            "name": "read_file",
                            "arguments": {"path": "test.txt"},
                        }
                    ],
                },
                {
                    "seq": seq + 2,
                    "role": "tool",
                    "id": f"tool-{index}",
                    "name": "read_file",
                    "ok": True,
                    "content": "tool output\n" * 10,
                },
            ]
        )
        turns.extend(
            [
                {"seq": seq, "frames": [{"type": "user", "text": text}]},
                {
                    "seq": seq + 1,
                    "frames": [
                        {"type": "thinking", "delta": "Thinking through this\n" * 5},
                        {"type": "text", "delta": answer},
                        {
                            "type": "tool_call",
                            "id": f"tool-{index}",
                            "name": "read_file",
                            "arguments": {"path": "test.txt"},
                        },
                        {
                            "type": "tool_result",
                            "id": f"tool-{index}",
                            "name": "read_file",
                            "ok": True,
                            "content": "tool output\n" * 10,
                            "diff": "--- a/test.txt\n+++ b/test.txt\n@@ -1 +1 @@\n-old\n+new",
                        },
                    ],
                },
            ]
        )
    return (
        {"title": "Browser regression", "turns": turns}
        if gui
        else {"title": "Browser regression", "messages": messages, "events": []}
    )
