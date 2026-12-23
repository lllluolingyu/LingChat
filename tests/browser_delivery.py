"""Exercise delivery indicators with the smoke test's controllable sockets."""

from __future__ import annotations


async def check_delivery(page, hello, gui, wait):
    last = page.locator(".row.user .delivery").last
    assert await last.get_attribute("data-state") == "sent"
    assert await last.inner_text() == ("已发送" if gui else "Sent")
    field = page.locator("#input")

    async def submit(text):
        await field.fill(text)
        await field.press("Enter")
        await last.wait_for()
        assert await last.get_attribute("data-state") == "sending"
        assert not await page.locator(".typing").count()
        client_id = await page.evaluate("__sent.at(-1).client_id")
        assert client_id
        return client_id

    async def receipt(ident, state):
        await page.evaluate(
            "msg => __emit(msg)",
            {"type": "delivery", "client_id": ident, "state": state},
        )

    first = await submit("/compact")
    await receipt("wrong-turn", "sent")
    assert await last.get_attribute("data-state") == "sending"
    await receipt(first, "sent")
    assert await last.get_attribute("data-state") == "sent"
    assert await last.is_visible() and await page.locator(".typing").is_visible()
    await page.evaluate("__emit({type:'error',message:'Model unavailable'})")
    assert await last.get_attribute("data-state") == "sent"
    await page.evaluate("__emit({type:'turn_end'})")
    await wait(page, "!document.querySelector('#attach').disabled")

    rejected = await submit("decline me")
    assert rejected != first
    await receipt(rejected, "failed")
    await page.evaluate(
        "__emit({type:'error',message:'Rejected'}); __emit({type:'turn_end'})"
    )
    assert await last.get_attribute("data-state") == "failed"
    assert (
        await page.locator(".row.user .bubble-user").last.inner_text() == "decline me"
    )

    # A command has no durable row and requires its receipt. Never resubmit.
    pending = await submit("/compact")
    before = await page.evaluate("__sent.length")
    await page.evaluate("__sockets.at(-1).close()")
    await page.locator('.delivery[data-state="unconfirmed"]').wait_for()
    await wait(
        page, "document.querySelector('#status-pill').dataset.state === 'connected'"
    )
    assert await last.get_attribute("data-state") == "unconfirmed"
    await page.evaluate(
        "msg => __emit(msg)",
        {
            **hello,
            "running": True,
            "last_client_id": pending,
            "active_command": "/compact",
        },
    )
    assert await last.get_attribute("data-state") == "sent"
    assert await page.get_by_text("/compact", exact=True).count() == 1
    assert await page.evaluate("__sent.length") == before
    await page.evaluate("__emit({type:'turn_end'})")
    await wait(page, "!document.querySelector('#attach').disabled")

    # A reconnect can precede acceptance. The matching turn_end should
    # settle the original badge even before the transcript reload finishes.
    late = await submit("late confirmation")
    await page.evaluate("__sockets.at(-1).close()")
    await page.locator('.delivery[data-state="unconfirmed"]').wait_for()
    await wait(
        page, "document.querySelector('#status-pill').dataset.state === 'connected'"
    )
    state = await last.evaluate(
        """(badge, id) => {
          __emit({type: 'turn_end', last_client_id: id});
          return badge.dataset.state;
        }""",
        late,
    )
    assert state == "sent"
    await wait(page, "!document.querySelector('#attach').disabled")

    # After a Home restart only the transcript remains. Repeated identical
    # text counts as a new submission only when a new occurrence is saved.
    text = "用的是expo glass effect"
    saved = {**hello["history"]}
    key = "turns" if gui else "messages"
    user = {"type": "user", "text": text}
    row = {"frames": [user]} if gui else {"role": "user", "text": text}
    saved[key] = [*saved[key], {**row, "seq": 100}]
    await page.evaluate("msg => __emit(msg)", {**hello, "history": saved})
    await submit(text)
    await page.evaluate("msg => __emit(msg)", {**hello, "history": saved})
    assert await last.get_attribute("data-state") == "sending"
    saved[key].append({**row, "seq": 101})
    await page.evaluate("msg => __emit(msg)", {**hello, "history": saved})
    assert await page.get_by_text(text, exact=True).count() == 2
    assert await last.get_attribute("data-state") == "sent"
    await page.evaluate("msg => __emit(msg)", hello)
