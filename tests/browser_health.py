"""Exercise the Home sidebar against changing health and failed requests."""

from __future__ import annotations

from typing import Any

HEALTHY = {
    "server": "running",
    "scheduler": "healthy",
    "last_scan": "2026-01-16T07:00:15+00:00",
    "database": "readable",
    "sessions": "readable",
    "model": "ready",
    "status": "healthy",
    "relay": "online",
    "active_turns": 0,
    "pending_notifications": 1,
    "pending_after_failure": 0,
    "paused_deliveries": 0,
}


async def check_health(page: Any) -> None:
    root = page.locator("#home-health")
    await root.locator("output", has_text="Healthy").wait_for()
    await root.locator("summary").click()
    await root.locator("dd", has_text="Online").wait_for()
    button = root.locator("button")
    target = "**/api/home/health"

    async def stale(route: Any) -> None:
        await route.fulfill(
            json={**HEALTHY, "status": "degraded", "scheduler": "stale"}
        )

    async def offline(route: Any) -> None:
        await route.fulfill(status=503)

    await page.route(target, stale)
    await button.click()
    await root.locator("output", has_text="Degraded").wait_for()
    assert "delayed" in await root.locator("p").inner_text()
    await page.route(target, offline)
    await button.click()
    await root.locator("output", has_text="Unavailable").wait_for()
    assert await root.locator("dd").count() == 0
    await page.unroute(target)
    await button.click()
    await root.locator("output", has_text="Healthy").wait_for()
    assert not await root.locator("p").is_visible()
    await root.locator("summary").click()
