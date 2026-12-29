"""Exercise real loopback authentication and grant controls using an offline model."""

from __future__ import annotations

import asyncio
import secrets
import socket
from contextlib import asynccontextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, patch

import uvicorn
from fastapi import FastAPI
from lingcore.message import ToolCall

from agentgui.backends.lingcore_backend import LingCoreBackend
from agentgui.catalog import Catalog, ModelEntry
from agentgui.server import create_app as gui_app
from lingchat.server import create_app
from tests.agentgui_fakes.llm import FakeLLM

if TYPE_CHECKING:
    from collections.abc import AsyncIterator

    from playwright.async_api import Browser


def offline_app(root: Path, token: str, gui: bool) -> FastAPI:
    profile = root / "config.yaml"
    profile.write_text(
        f"name: browser\nworkspace: {root}\nllm: {{model: fake}}\n"
        "tools: [run_shell]\ntool_options:\n  run_shell:\n    require_confirmation: true\n"
    )

    def command(index: int) -> dict[str, list[ToolCall]]:
        return {
            "tool_calls": [
                ToolCall(
                    id=str(index), name="run_shell", arguments={"command": "echo ok"}
                )
            ]
        }

    model = FakeLLM(
        [
            command(1),
            command(2),
            {"text": "First complete"},
            command(3),
            {"text": "Second complete"},
        ]
    )
    if not gui:
        return create_app(profile, auth_token=token, llm_factory=lambda: model)
    entry = ModelEntry("fake", "Fake", "lingcore", options={"profile": str(profile)})
    app = gui_app(
        catalog=Catalog([entry]),
        store_path=root / "gui.db",
        auth_token=token,
        backend_factory=lambda _, store, cache: LingCoreBackend(
            store, cache, lambda: model
        ),
    )
    app.state.store.create(entry, str(root), "edit")
    return app


@asynccontextmanager
async def loopback(app: FastAPI) -> AsyncIterator[str]:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        server = uvicorn.Server(
            uvicorn.Config(
                app, access_log=False, log_level="warning", timeout_graceful_shutdown=3
            )
        )
        worker = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with asyncio.timeout(10):
                while not server.started:
                    if worker.done():
                        await worker
                        raise RuntimeError("Test server exited before startup")
                    await asyncio.sleep(0.01)
            yield f"http://127.0.0.1:{sock.getsockname()[1]}"
        finally:
            server.should_exit = True
            await worker


async def check_login(browser: Browser, gui: bool) -> None:
    with (
        TemporaryDirectory() as root,
        patch("agentgui.server.live_models", new=AsyncMock(return_value=([], None))),
    ):
        token = secrets.token_urlsafe(32)
        app = offline_app(Path(root), token, gui)
        access = app.state.browser_access
        with patch("sys.stdout.isatty", return_value=gui):
            fragment = access.launch_fragment()
        async with loopback(app) as origin:
            context = await browser.new_context()
            try:
                page = await context.new_page()
                page.set_default_timeout(10000)
                urls: list[str] = []
                sockets: list[str] = []
                page.on("request", lambda req: urls.append(req.url))
                page.on("websocket", lambda ws: sockets.append(ws.url))
                await page.goto(origin + "/" + fragment)
                if gui:
                    await page.locator("#new-chat-cancel").click()
                    await page.locator(".session-select").first.click()

                async def submit(text: str) -> None:
                    await page.locator("#input").fill(text)
                    await page.locator("#send").click()
                    await page.locator("#confirm-allow-session").wait_for()
                    assert await page.locator("#confirm-cmd").inner_text() == "echo ok"

                assert not await page.locator("#clear-grants").is_visible()
                await submit("first")
                await page.locator("#confirm-allow-session").click()
                # The second identical command should run without another click.
                await page.get_by_text("First complete", exact=True).first.wait_for()
                grants = page.locator("#clear-grants")
                await grants.wait_for()
                assert "1" in await grants.inner_text()
                assert fragment not in page.url
                await page.reload()
                await grants.wait_for()
                await grants.click()
                await grants.wait_for(state="hidden")
                await submit("second")
                await page.locator("#confirm-deny").click()
                await page.get_by_text("Second complete", exact=True).first.wait_for()
                assert len(sockets) >= 2 and not access.tickets
                assert sum("/api/ws-ticket" in url for url in urls) >= 2
                assert all(
                    token not in url and fragment[1:] not in url
                    for url in urls + sockets
                )
            finally:
                await context.close()
    print(
        f"{'AgentGUI' if gui else 'LingChat'}: real login, reconnect and grants passed",
        flush=True,
    )
