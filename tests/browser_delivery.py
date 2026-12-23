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

    # A socket drop before the acknowledgement can be resolved only with
    # a matching receipt on the reconnect snapshot. Never resubmit.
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
