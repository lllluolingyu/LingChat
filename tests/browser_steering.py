"""Drive the shared live controls with each app's real composer and socket."""

from __future__ import annotations

from typing import Any

from playwright.async_api import Page


async def check_steering(page: Page, hello: dict[str, Any]) -> None:
    async def emit(**frame: Any) -> None:
        await page.evaluate("frame => __emit(frame)", frame)

    button = page.locator("#steer")
    stop = page.locator("#stop")
    draft = page.locator("#input")
    assert await button.is_hidden()
    await emit(**dict(hello, running=True, turn_id="unsupported"))
    assert await button.is_hidden() and await stop.is_visible()

    start = dict(hello, can_steer=True)
    await emit(**start)
    await draft.fill("first message")
    await draft.press("Enter")
    original = await page.evaluate("__sent.at(-1).client_id")
    assert await button.is_hidden()
    await emit(type="delivery", state="sent", client_id=original)
    assert await button.is_visible() and await button.is_disabled()
    await draft.fill("/compact")
    assert await button.is_disabled()
    await draft.fill("change direction")
    await button.click()
    msg = await page.evaluate("__sent.at(-1)")
    assert msg == {
        "type": "steer",
        "turn_id": original,
        "text": "change direction",
        "client_id": msg["client_id"],
    }
    report = {"text": msg["text"], "client_id": msg["client_id"]}
    await emit(type="steer_queued", **report)
    assert await draft.input_value() == msg["text"] and not await draft.is_editable()
    assert await button.is_hidden() and await stop.is_enabled()
    await emit(**dict(start, running=True, turn_id=original, queued_steer=report))
    assert not await draft.is_editable()
    await emit(type="cancelled", steered=True)
    await emit(
        type="steer_started", history=hello["history"], client_id=msg["client_id"]
    )
    assert await draft.input_value() == "" and await draft.is_editable()
    assert await button.is_visible() and await stop.is_visible()
    await draft.fill("second instruction")
    await draft.press("Enter")
    second = await page.evaluate("__sent.at(-1)")
    assert second["turn_id"] == msg["client_id"]
    assert second["client_id"] != msg["client_id"]
    await emit(type="steer_queued", client_id=second["client_id"], text=second["text"])
    await stop.click()
    assert await page.evaluate("__sent.at(-1).type") == "stop"
    await emit(
        type="steer_returned", client_id=second["client_id"], text=second["text"]
    )
    await emit(type="turn_end")
    assert await draft.is_editable() and await draft.input_value() == second["text"]
    assert await button.is_hidden()
    await emit(**dict(start, running=True, turn_id="next"))
    await button.click()
    third = await page.evaluate("__sent.at(-1)")
    await emit(type="steer_rejected", client_id=third["client_id"])
    assert await draft.is_editable() and await draft.input_value() == second["text"]
    await button.click()
    last = await page.evaluate("__sent.at(-1)")
    await emit(**dict(start, recent_client_ids=[last["client_id"]]))
    assert await draft.is_editable() and await draft.input_value() == ""
    assert await page.evaluate("__sent.at(-1)") == last
    await page.evaluate("data => { __sent.length = 0; __emit(data); }", hello)
