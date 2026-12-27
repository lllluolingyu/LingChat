"""Exercise rejection, cancellation and retry in both inline editors."""

from __future__ import annotations

from playwright.async_api import Page


async def check_edit(page: Page) -> None:
    row = page.locator(".row.user").first
    button = row.locator(".user-actions .edit-btn:not(.fork-btn)")
    original = await row.locator(".bubble-user").text_content()
    await button.click()
    edit = row.locator(".user-edit-input")
    text = "  /plan  indented\n\n"
    await edit.fill(text)
    before = await page.evaluate("__sent.length")
    await edit.dispatch_event(
        "keydown", {"key": "Enter", "ctrlKey": True, "isComposing": True}
    )
    assert await page.evaluate("__sent.length") == before
    await edit.press("Control+Enter")
    assert await page.evaluate("__sent.at(-1).text") == text
    assert await page.locator(".tool-card").count() == 20
    assert await row.locator(".btn-primary").is_disabled()

    await page.evaluate("__emit({type:'edit_rejected', message:'Check the profile'})")
    assert await row.get_by_role("alert").inner_text() == "Check the profile"
    assert await edit.input_value() == text
    assert await edit.evaluate("input => document.activeElement === input")
    assert await row.locator(".delivery").get_attribute("data-state") == "sent"
    assert await page.locator("#attach").is_enabled()
    assert await page.locator(".tool-card").count() == 20
    await edit.press("Escape")
    assert await row.locator(".bubble-user").text_content() == original
    assert await row.get_by_role("alert").count() == 0

    await button.click()
    await edit.fill(text)
    await row.locator(".btn-primary").click()
    await page.evaluate("__emit({type:'edit_rejected', message:'Please retry'})")
    await edit.press("Control+Enter")
    assert await page.evaluate("__sent.length") == before + 3
    assert await page.evaluate("__sent.at(-1).text") == text
    await page.evaluate("__emit({type:'edit_accepted',seq:0})")
    assert await edit.count() == 0
    assert await row.locator(".bubble-user").text_content() == text
    assert await page.locator(".tool-card").count() == 0
    await page.evaluate("__emit({type:'turn_end'})")
