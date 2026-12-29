"""Smoke test an installed LingChat wheel with ``python -I check-wheel.py``.

Run outside the source checkout. No provider credentials or native agent CLIs
are needed: import both servers and serve their packaged browser assets.
"""

from __future__ import annotations

import re
import subprocess
import sys
import tempfile
import time
from collections.abc import AsyncIterator
from importlib.metadata import version
from pathlib import Path
from urllib.parse import urljoin

from lingcore.llm import LLMChunk
from lingcore.profiles import initialize_profile
from starlette.testclient import TestClient

import agentgui
import lingchat
from agentgui.catalog import Catalog, ModelEntry
from agentgui.server import create_app as create_gui
from lingchat.server import create_app as create_legacy


class OfflineModel:
    async def stream(
        self, messages: object, tools: object = None
    ) -> AsyncIterator[LLMChunk]:
        yield LLMChunk(text_delta="done")
        yield LLMChunk(finish_reason="stop")


def check_home(root: Path) -> None:
    """Exercise the installed service entry point without touching system services."""
    for args in (
        ["-m", "lingchat", "service", "--help"],
        ["-c", "import lingchat.service.runner"],
    ):
        subprocess.run([sys.executable, "-I", *args], check=True, capture_output=True)
    daily = initialize_profile("daily", destination=root / "daily")
    app = create_legacy(daily, host_home=True, auth_token="wheel-test")
    with TestClient(app) as client:
        assert client.get("/api/home/health").status_code == 401
        assert app.state.health.activity is not None
        deadline = time.monotonic() + 8
        while True:
            response = client.get(
                "/api/home/health", headers={"X-LingChat-Token": "wheel-test"}
            )
            assert response.status_code == 200
            report = response.json()
            assert report["home"] == "running" and report["sessions"] == "readable"
            if report["scheduler"] == "healthy":
                assert report["database"] == "readable"
                break
            assert time.monotonic() < deadline, (
                "Home scheduler never completed its initial scan"
            )
            time.sleep(0.25)
    print("Installed Home manager, scheduler and authenticated health checks passed")


def main() -> None:
    for package in (lingchat, agentgui):
        assert package.__file__ is not None
        assert (
            Path(package.__file__).resolve().is_relative_to(Path(sys.prefix).resolve())
        ), f"{package.__name__} was imported from a checkout, not the installed wheel"
        subprocess.run(
            [sys.executable, "-I", "-m", package.__name__, "--help"],
            check=True,
            capture_output=True,
            text=True,
        )

    with tempfile.TemporaryDirectory(prefix="lingchat-wheel-") as directory:
        root = Path(directory)
        check_home(root)
        profile = root / "config.yaml"
        profile.write_text(
            f"name: wheel-check\nworkspace: {root.as_posix()}\n"
            "llm:\n  model: fake\ntools: []\n",
            encoding="utf-8",
        )
        catalog = Catalog(
            [ModelEntry("fake", "Fake", "lingcore", options={"profile": str(profile)})]
        )
        apps = (
            create_legacy(profile, require_auth=False, llm_factory=OfflineModel),
            create_gui(catalog=catalog, store_path=root / "gui.db", require_auth=False),
        )
        for app in apps:
            with TestClient(app) as client:
                index = client.get("/")
                assert index.status_code == 200
                pending = re.findall(r'(?:src|href)="(/[^\"]+)"', index.text)
                seen: set[str] = set()
                while pending:
                    path = pending.pop()
                    if path in seen:
                        continue
                    seen.add(path)
                    response = client.get(path)
                    assert response.status_code == 200, f"{app.title}: missing {path}"
                    if path.endswith(".js"):
                        refs = re.findall(r'from\s+"([./][^\"]+)"', response.text)
                    elif path.endswith(".css"):
                        refs = re.findall(r'url\(["\']?([^"\')]+)', response.text)
                    else:
                        refs = []
                    pending.extend(urljoin(path, ref) for ref in refs)
                assert {
                    "/shared/markdown.js",
                    "/shared/browser-auth.js",
                    "/shared/model-picker.js",
                    "/shared/model-picker.css",
                    "/shared/steering.js",
                    "/shared/steering.css",
                } <= seen
                assert any(path.endswith(".woff2") for path in seen)
                assert client.get("/api/sessions").status_code == 200
                if app is apps[0]:
                    assert {"/js/health.js", "/health.css"} <= seen
                    # Exercise the installed core's Final event and stored reply
                    # boundary, including the minimum supported release.
                    with client.websocket_connect("/ws") as ws:
                        hello = ws.receive_json()
                        assert hello["type"] == "hello" and hello["can_steer"] is True
                        ws.send_json({"type": "user", "text": "hello"})
                        while (frame := ws.receive_json())["type"] != "final":
                            assert frame["type"] not in ("error", "turn_end"), frame
                        assert frame["text"] == "done" and frame["seq"] == 1
                print(f"{app.title}: installed assets and session API passed")
    print(f"Installed LingChat {version('lingchat')} / LingCore {version('lingcore')}")


if __name__ == "__main__":
    main()
