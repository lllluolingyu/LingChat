from __future__ import annotations

from pathlib import Path

import pytest

from agentgui.catalog import (
    _CATALOG_WITH_PSYCHO,
    _ORIGINAL_CATALOG,
    Catalog,
    ModelEntry,
    config_path,
)
from agentgui.store import Store


def test_default_catalog_has_explicit_backends(tmp_path: Path):
    catalog = Catalog.load_default()
    assert {e.backend for e in catalog.entries.values()} == {
        "claude",
        "codex",
        "agy",
        "lingcore",
    }


def test_coding_profile_label_follows_stock_catalog_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    path = config_path()
    assert Catalog.load().entries["cheap-deepseek"].label == "LingCore · Coding"
    path.write_text(_CATALOG_WITH_PSYCHO)
    coding = Catalog.load().entries["cheap-deepseek"]
    assert coding.label == "LingCore · Coding"
    assert Path(coding.options["profile"]).name == "coding"
    assert path.read_text() == _CATALOG_WITH_PSYCHO
    path.write_text(_CATALOG_WITH_PSYCHO.replace("cost-effective", "Private"))
    assert Catalog.load().entries["cheap-deepseek"].label == "LingCore · Private"


def test_existing_default_catalog_gets_agy_but_custom_catalogs_stay_explicit(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    path = config_path()
    path.parent.mkdir()
    path.write_text(_ORIGINAL_CATALOG)
    assert Catalog.load().entries["agy"].backend == "agy"
    assert Catalog.load().entries["lingcore-daily"].backend == "lingcore"
    assert Catalog.load().entries["lingcore-psycho"].backend == "lingcore"
    assert path.read_text() == _ORIGINAL_CATALOG
    assert "agy" not in Catalog.load(path).entries
    path.write_text('[[model]]\nid="custom"\nbackend="codex"')
    assert list(Catalog.load().entries) == ["custom"]


def test_store_persists_turns_and_forks(tmp_path: Path):
    catalog = Catalog.load_default()
    store = Store(tmp_path / "sessions.db")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    rec = store.create(catalog.entries["gpt-codex"], str(workspace))
    store.put_turn(rec.id, 0, "user", [{"type": "user", "text": "hello"}])
    store.append_frame(rec.id, 0, {"type": "text", "delta": "hi"})
    assert store.turns(rec.id)[0]["frames"][-1]["delta"] == "hi"
    fork = store.clone(rec, "native-child", 0)
    assert fork.parent_id == rec.id
    assert store.turns(fork.id)[0]["seq"] == 0
    [listed] = [s for s in store.list_sessions() if s["id"] == rec.id]
    assert listed["message_count"] == 1 and "options" not in listed
    store.close()


def test_store_coalesces_consecutive_deltas(tmp_path: Path):
    store = Store(tmp_path / "sessions.db")
    rec = store.create(Catalog.load_default().entries["gpt-codex"], str(tmp_path))
    store.put_turn(rec.id, 1, "assistant", [])
    for msg in [
        {"type": "thinking", "delta": "a"},
        {"type": "thinking", "delta": "b"},
        {"type": "text", "delta": "he"},
        {"type": "text", "delta": "llo"},
        {"type": "tool_call", "id": "t"},
        {"type": "text", "delta": "!"},
    ]:
        store.append_frame(rec.id, 1, msg)
    store.append_frame(rec.id, 7, {"type": "text", "delta": "no row"})
    assert store.turns(rec.id)[0]["frames"] == [
        {"type": "thinking", "delta": "ab"},
        {"type": "text", "delta": "hello"},
        {"type": "tool_call", "id": "t"},
        {"type": "text", "delta": "!"},
    ]
    store.close()


def test_legacy_autonomy_rows_are_renamed_on_open(tmp_path: Path):
    """Left alone, a legacy row would not error -- it would quietly get more.

    Codex and LingCore compare autonomy with ``==`` and fall through to their
    permissive branch, so an unrenamed ``read-only`` row would earn a
    workspace-write sandbox. Only Claude would fail loudly.
    """

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    store = Store(tmp_path / "gui.db")
    entry = ModelEntry("codex", "Codex", "codex")
    stale = store.create(entry, str(workspace), "ask")
    modern = store.create(entry, str(workspace), "edit")
    with store.db:
        store.db.execute(
            "UPDATE sessions SET autonomy = 'read-only' WHERE id = ?", (stale.id,)
        )
        store.db.execute(
            "UPDATE sessions SET autonomy = 'auto-edit' WHERE id = ?", (modern.id,)
        )
    store.close()

    store = Store(tmp_path / "gui.db")
    try:
        assert store.get(stale.id).autonomy == "ask"
        assert store.get(modern.id).autonomy == "edit"
    finally:
        store.close()
