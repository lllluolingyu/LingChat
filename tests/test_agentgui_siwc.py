from __future__ import annotations

import asyncio

from lingcore.siwc import SIWCAuth, SIWCCredentialStore

from agentgui import diagnostics
from agentgui.catalog import Catalog, ModelEntry


def test_doctor_reports_siwc_session_without_refreshing_it(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "config"))
    profile = tmp_path / "siwc.yaml"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    profile.write_text(
        f"name: ChatGPT\nworkspace: {workspace}\n"
        "llm:\n  backend: openai-siwc\n  model: gpt-listed\n"
        "tools: []\n"
    )
    store = SIWCCredentialStore()
    store.save_account(
        {
            "client_id": "oaiapp_siwc_test",
            "issuer": "https://auth.openai.com",
            "subject": "subject-siwc-test",
            "email": "siwc@example.test",
            "ext_agent_host_id": "urn:uuid:siwc-test-host",
            "id_token": "id-token",
            "access_token": "access-token",
            "refresh_token": "refresh-token",
            "access_token_expires_at": 0,
            "earliest_refresh_at": 0,
            "scopes": ["chatgpt.tokens.use.direct"],
            "saved_at": 1,
        }
    )

    async def probe(*_args):
        return True, "available"

    monkeypatch.setattr(diagnostics, "probe", probe)
    monkeypatch.setattr(diagnostics, "has_bwrap", lambda: True)

    def unexpected_refresh(*_args):
        raise AssertionError("doctor must only inspect saved SIWC credentials")

    monkeypatch.setattr(SIWCAuth, "access_token", unexpected_refresh)
    catalog = Catalog(
        [
            ModelEntry(
                "siwc",
                "ChatGPT via LingCore",
                "lingcore",
                options={"profile": str(profile)},
            )
        ]
    )

    report = asyncio.run(diagnostics.doctor(catalog))
    profile_check = next(
        item for item in report["checks"] if item["name"] == f"Profile: {profile}"
    )
    assert profile_check["ok"] is True
    assert "SIWC session saved with ChatGPT plan permission" in profile_check["detail"]

    store.update_account("oaiapp_siwc_test", {"scopes": None})
    malformed_report = asyncio.run(diagnostics.doctor(catalog))
    malformed_profile_check = next(
        item
        for item in malformed_report["checks"]
        if item["name"] == f"Profile: {profile}"
    )
    assert malformed_profile_check["ok"] is False
    assert "without ChatGPT plan permission" in malformed_profile_check["detail"]
