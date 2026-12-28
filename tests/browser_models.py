"""Check the same model controls in both browser compositions."""

from __future__ import annotations

from typing import Any

from playwright.async_api import Page


async def check_models(page: Page, hello: dict[str, Any]) -> None:
    picker = {
        "names": ["quick", "slow"],
        "name": "quick",
        "model": "deepseek-flash",
        "backend": "openai",
        "efforts": ["low", "high", "max"],
        "effort": "high",
    }
    empty = dict(
        hello, picker=picker, history={"messages": [], "turns": [], "events": []}
    )
    await page.evaluate("data => __emit(data)", empty)
    assert "deepseek-flash" in await page.locator(".empty-sub").inner_text()
    model = page.locator("#profile-model")
    effort = page.locator("#profile-effort")
    assert await model.is_visible() and await effort.input_value() == "high"
    assert await effort.locator("option").all_text_contents() == picker["efforts"]
    draft = page.locator("#input")
    await draft.fill("keep this draft")
    await effort.select_option("max")
    assert await page.evaluate("__sent.at(-1)") == {
        "type": "select_model",
        "name": "quick",
        "effort": "max",
        "confirm_history": False,
    }
    assert await model.is_disabled() and await page.locator("#send").is_disabled()
    await page.evaluate(
        "picker => __emit({type:'model_state', picker})", dict(picker, effort="max")
    )
    assert await effort.input_value() == "max" and await model.is_enabled()
    page.once("dialog", lambda dialog: dialog.dismiss())
    await model.select_option("slow")
    assert await model.input_value() == "quick"
    page.once("dialog", lambda dialog: dialog.accept())
    await model.select_option("slow")
    assert await page.evaluate("__sent.at(-1).confirm_history === true")
    await page.evaluate(
        "picker => __emit({type:'model_state', picker})",
        dict(picker, name="slow", model="big", efforts=[], effort=None),
    )
    assert await draft.input_value() == "keep this draft"
    assert not await effort.is_visible()
    assert await model.input_value() == "slow"
    assert "big" in await page.locator(".empty-sub").inner_text()
    await page.evaluate(
        "data => __emit(data)", dict(hello, picker=picker, running=True)
    )
    assert await model.is_disabled()
    choices = [
        {"name": "quick", "backend": "openai", "status": "ready"},
        {"name": "slow", "backend": "codex", "status": "sign_in"},
    ]
    await page.evaluate(
        "data => __emit(data)", dict(hello, picker=dict(picker, choices=choices))
    )
    assert await model.locator("option").last.is_disabled()
    setup = {
        "type": "model_setup",
        "session": hello["session"],
        "choices": choices,
        "hint": "Set EXAMPLE_API_KEY",
        "has_history": True,
    }
    await page.evaluate("data => __emit(data)", dict(setup, requires_consent=True))
    panel = page.locator("#model-setup")
    assert await panel.is_visible() and not await model.is_visible()
    chinese = await page.evaluate("document.documentElement.lang.startsWith('zh')")
    assert await panel.locator("h2").inner_text() == (
        "确认向哪个模型发送此对话" if chinese else "Confirm where to send this chat"
    )
    assert "EXAMPLE_API_KEY" not in await panel.inner_text()
    assert await panel.locator("button").nth(1).is_disabled()
    before = await page.evaluate("__sent.length")
    page.once("dialog", lambda dialog: dialog.dismiss())
    await panel.locator("button").first.click()
    assert await page.evaluate("__sent.length") == before
    await panel.locator(".retry-setup").click()
    assert await page.evaluate("__sent.at(-1)") == {"type": "retry_setup"}
    assert await panel.locator(".retry-setup").is_disabled()
    await page.evaluate("data => __emit(data)", setup)
    assert "EXAMPLE_API_KEY" in await panel.inner_text()
    page.once("dialog", lambda dialog: dialog.accept())
    await panel.locator("button").first.click()
    assert await page.evaluate("__sent.at(-1)") == {
        "type": "select_model",
        "name": "quick",
        "confirm_history": True,
    }
    await page.evaluate("data => __emit(data)", hello)
    assert not await panel.is_visible()
    assert await draft.input_value() == "keep this draft"
    await draft.fill("")
    await page.evaluate("data => { __sent.length = 0; __emit(data); }", hello)
    assert not await model.is_visible()
