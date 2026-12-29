"""GUI display history. Native histories stay owned by their agent backend."""

from __future__ import annotations

import json
import os
import sqlite3
from collections.abc import Callable
from copy import deepcopy
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal, get_args
from uuid import uuid4

from lingcore.paths import prepare_private_database

from .catalog import ModelEntry

# Consecutive streaming deltas of one kind are stored as a single frame.
_DELTA_TYPES = {"text", "thinking"}


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def state_path() -> Path:
    return (
        Path(os.environ.get("XDG_STATE_HOME", str(Path.home() / ".local/state")))
        / "agentgui/sessions.db"
    )


# What the agent may do *without* asking. ``ask`` reads freely and raises an
# approval for every write or command; ``edit`` writes inside the workspace
# silently and still asks to step outside it. Consumers import these rather than
# copying the values, so a level cannot be accepted by one layer and rejected by
# the next -- typing a request model with ``Autonomy`` earns the rejection for
# free, and ``get_args`` keeps the runtime set from drifting from the type.
Autonomy = Literal["ask", "edit"]
AUTONOMY_LEVELS: frozenset[str] = frozenset(get_args(Autonomy))


@dataclass
class SessionRecord:
    id: str
    backend: str
    model_id: str
    workspace: str
    # True by construction, not by enforcement: ``_session`` hydrates rows
    # unvalidated, so the DDL rename above is what keeps old rows honest.
    autonomy: Autonomy
    title: str
    native_id: str | None
    parent_id: str | None
    created_at: str
    updated_at: str
    native_model: str
    options: dict[str, Any]
    model_label: str

    def to_wire(self) -> dict[str, Any]:
        result = asdict(self)
        # Profiles can contain provider settings; only expose the display metadata.
        result.pop("options")
        return result


class Store:
    def __init__(self, path: str | Path | None = None) -> None:
        target = Path(path) if path is not None else state_path()
        self.native_reader: (
            Callable[[SessionRecord, list[dict[str, Any]]], list[dict[str, Any]]] | None
        ) = None
        self._volatile: set[str] = set()
        self._scratch: sqlite3.Connection | None = None
        self.temporary = str(target) == ":memory:"
        opened: sqlite3.Connection | None = None
        try:
            prepare_private_database(target)
            opened = sqlite3.connect(target, check_same_thread=False)
            self._initialize(opened, temporary=self.temporary)
        except (OSError, sqlite3.Error):
            if opened is not None:
                opened.close()
            self.temporary = True
            opened = sqlite3.connect(":memory:", check_same_thread=False)
            self._initialize(opened, temporary=True)
        self.db = opened

    @staticmethod
    def _initialize(db: sqlite3.Connection, *, temporary: bool) -> None:
        if temporary:
            db.execute("PRAGMA temp_store=MEMORY")
            db.execute("PRAGMA max_page_count=16384")
        db.row_factory = sqlite3.Row
        db.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY, backend TEXT NOT NULL, model_id TEXT NOT NULL,
                workspace TEXT NOT NULL, autonomy TEXT NOT NULL, title TEXT NOT NULL,
                native_id TEXT, parent_id TEXT, created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL, native_model TEXT NOT NULL,
                options TEXT NOT NULL, model_label TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS native_owners (
                session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
                native_id TEXT NOT NULL, database_id TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS turns (
                session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
                seq INTEGER, role TEXT NOT NULL, frames_json TEXT NOT NULL,
                created_at TEXT NOT NULL, PRIMARY KEY(session_id, seq)
            );
            DROP TABLE IF EXISTS wire_events;
            -- Rows predating the two-level model. Renaming them is not cosmetic:
            -- the backends test autonomy with ``==`` and fall through to their
            -- permissive branch, so an unrenamed ``read-only`` row would quietly
            -- earn a workspace-write sandbox instead of erroring.
            UPDATE sessions SET autonomy = 'ask' WHERE autonomy = 'read-only';
            UPDATE sessions SET autonomy = 'edit' WHERE autonomy = 'auto-edit';
        """)

    def close(self) -> None:
        if self._scratch is not None:
            self._scratch.close()
        self.db.close()

    def _for(self, sid: str) -> sqlite3.Connection:
        if sid in self._volatile:
            assert self._scratch is not None
            return self._scratch
        return self.db

    def keep_in_memory(self, rec: SessionRecord) -> None:
        if rec.id in self._volatile:
            return
        if self._scratch is None:
            self._scratch = sqlite3.connect(":memory:", check_same_thread=False)
            self._initialize(self._scratch, temporary=True)
        self._insert(self._scratch, rec)
        self._volatile.add(rec.id)

    @staticmethod
    def _insert(db: sqlite3.Connection, rec: SessionRecord) -> None:
        values = asdict(rec)
        values["options"] = json.dumps(rec.options)
        with db:
            db.execute(
                "INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                tuple(values.values()),
            )

    def create(
        self,
        entry: ModelEntry,
        workspace: str,
        autonomy: Autonomy = "ask",
        *,
        native_id: str | None = None,
        parent_id: str | None = None,
        title: str = "New chat",
        persistent: bool = True,
    ) -> SessionRecord:
        root = Path(workspace).expanduser().resolve()
        if not root.is_dir():
            raise ValueError("workspace must be an existing directory")
        if autonomy not in AUTONOMY_LEVELS:
            raise ValueError("invalid autonomy level")
        stamp = now()
        rec = SessionRecord(
            uuid4().hex,
            entry.backend,
            entry.id,
            str(root),
            autonomy,
            title,
            native_id,
            parent_id,
            stamp,
            stamp,
            entry.native_model,
            deepcopy(entry.options),
            entry.label,
        )
        if persistent:
            self._insert(self.db, rec)
        else:
            self.keep_in_memory(rec)
        return rec

    def get(self, sid: str) -> SessionRecord | None:
        db = self._for(sid)
        row = db.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone()
        return None if row is None else _session(row)

    def save(self, rec: SessionRecord) -> None:
        db = self._for(rec.id)
        rec.updated_at = now()
        with db:
            db.execute(
                "UPDATE sessions SET title=?, native_id=?, options=?, updated_at=? WHERE id=?",
                (
                    rec.title,
                    rec.native_id,
                    json.dumps(rec.options),
                    rec.updated_at,
                    rec.id,
                ),
            )

    def own_native(self, rec: SessionRecord, path: Path) -> None:
        """Only new native conversations created here acquire this link."""
        if rec.backend != "lingcore" or not rec.native_id:
            raise ValueError("Expected a new LingCore conversation")
        info = path.stat()
        db = self._for(rec.id)
        with db:
            db.execute(
                "INSERT INTO native_owners VALUES(?,?,?)",
                (rec.id, rec.native_id, f"{info.st_dev}:{info.st_ino}"),
            )

    def owns_native(self, rec: SessionRecord, path: Path | None = None) -> bool:
        db = self._for(rec.id)
        row = db.execute(
            "SELECT database_id FROM native_owners WHERE session_id=? AND native_id=?",
            (rec.id, rec.native_id),
        ).fetchone()
        if not row:
            return False
        if path is None:
            return True
        info = path.stat()
        return bool(
            row[0] == f"{info.st_dev}:{info.st_ino}"
            and not db.execute(
                "SELECT 1 FROM sessions WHERE backend='lingcore' AND native_id=? AND id!=? LIMIT 1",
                (rec.native_id, rec.id),
            ).fetchone()
        )

    def list_sessions(self) -> list[dict[str, Any]]:
        query = (
            "SELECT s.*, (SELECT count(*) FROM turns WHERE session_id=s.id) AS n,"
            " EXISTS(SELECT 1 FROM native_owners o WHERE o.session_id=s.id AND o.native_id=s.native_id) AS owned"
            " FROM sessions s ORDER BY updated_at DESC"
        )
        rows = [
            row for row in self.db.execute(query) if row["id"] not in self._volatile
        ]
        if self._scratch is not None:
            rows.extend(self._scratch.execute(query))
            rows.sort(key=lambda row: row["updated_at"], reverse=True)
        return [
            {
                **_session(row, frozenset({"n", "owned"})).to_wire(),
                "message_count": row["n"],
                "owns_native": bool(row["owned"]),
            }
            for row in rows
        ]

    def next_seq(self, sid: str) -> int:
        db = self._for(sid)
        return int(
            db.execute(
                "SELECT coalesce(max(seq), -1)+1 FROM turns WHERE session_id=?", (sid,)
            ).fetchone()[0]
        )

    def put_turn(
        self, sid: str, seq: int, role: str, frames: list[dict[str, Any]]
    ) -> None:
        db = self._for(sid)
        with db:
            db.execute(
                "INSERT OR REPLACE INTO turns VALUES (?,?,?,?,?)",
                (sid, seq, role, json.dumps(frames), now()),
            )
            db.execute("UPDATE sessions SET updated_at=? WHERE id=?", (now(), sid))

    def append_frame(self, sid: str, seq: int, msg: dict[str, Any]) -> None:
        """Append a transcript frame, merging it into a preceding same-kind delta."""
        db = self._for(sid)
        with db:
            row = db.execute(
                "SELECT frames_json FROM turns WHERE session_id=? AND seq=?",
                (sid, seq),
            ).fetchone()
            if row is None:
                return
            frames = json.loads(row[0])
            last = frames[-1] if frames else None
            if (
                last
                and msg["type"] in _DELTA_TYPES
                and last["type"] == msg["type"]
                and last.keys() == msg.keys() == {"type", "delta"}
            ):
                last["delta"] += msg["delta"]
            else:
                frames.append(msg)
            db.execute(
                "UPDATE turns SET frames_json=? WHERE session_id=? AND seq=?",
                (json.dumps(frames), sid, seq),
            )

    def turns(self, sid: str) -> list[dict[str, Any]]:
        rows = self.cached_turns(sid)
        if self.native_reader is not None and sid not in self._volatile:
            rec = self.get(sid)
            if rec and rec.backend == "lingcore" and rec.native_id:
                return self.native_reader(rec, rows)
        return rows

    def cached_turns(self, sid: str) -> list[dict[str, Any]]:
        db = self._for(sid)
        return [
            {"seq": r["seq"], "role": r["role"], "frames": json.loads(r["frames_json"])}
            for r in db.execute(
                "SELECT * FROM turns WHERE session_id=? ORDER BY seq", (sid,)
            )
        ]

    def truncate(self, sid: str, seq: int) -> None:
        db = self._for(sid)
        with db:
            db.execute("DELETE FROM turns WHERE session_id=? AND seq>=?", (sid, seq))

    def replace_turns(self, sid: str, turns: list[dict[str, Any]]) -> None:
        db = self._for(sid)
        with db:
            db.execute("DELETE FROM turns WHERE session_id=?", (sid,))
            db.executemany(
                "INSERT INTO turns VALUES (?,?,?,?,?)",
                [
                    (sid, t["seq"], t["role"], json.dumps(t["frames"]), now())
                    for t in turns
                ],
            )

    def append_status(self, sid: str, frames: list[dict[str, Any]]) -> None:
        turns = self.cached_turns(sid)
        if not frames or not turns:
            return
        last = turns[-1]
        last["frames"].extend(f for f in frames if f not in last["frames"])
        self.put_turn(sid, last["seq"], last["role"], last["frames"])

    def clone(
        self,
        rec: SessionRecord,
        native_id: str | None,
        through_seq: int | None = None,
        *,
        options: dict[str, Any] | None = None,
    ) -> SessionRecord:
        entry = ModelEntry(
            rec.model_id,
            rec.model_label,
            rec.backend,
            rec.native_model,
            options if options is not None else rec.options,
        )
        child = self.create(
            entry,
            rec.workspace,
            rec.autonomy,
            native_id=native_id,
            parent_id=rec.id,
            title=rec.title + " (fork)",
        )
        turns = [
            t
            for t in self.cached_turns(rec.id)
            if through_seq is None or t["seq"] <= through_seq
        ]
        self.replace_turns(child.id, turns)
        return child

    def delete(self, sid: str) -> bool:
        db = self._for(sid)
        with db:
            deleted = db.execute("DELETE FROM sessions WHERE id=?", (sid,)).rowcount > 0
        self._volatile.discard(sid)
        return deleted


def _session(row: sqlite3.Row, exclude: frozenset[str] = frozenset()) -> SessionRecord:
    raw = {k: row[k] for k in row.keys() if k not in exclude}
    raw["options"] = json.loads(raw["options"])
    return SessionRecord(**raw)
