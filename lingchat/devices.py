"""One pending invitation per server, durable grants per host and mobile address."""

from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import re
import secrets
import sqlite3
import time
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

import segno
from fastapi import HTTPException, WebSocket
from lingcore.config import AgentProfile
from lingcore.errors import ConfigError
from lingcore.paths import prepare_private_database
from starlette.requests import HTTPConnection

if TYPE_CHECKING:
    from lingchat.encrypted import EncryptedMobile

PAIR_SECONDS = 120
DEVICE_SECONDS = 90 * 86400


def mobile_origin(value: str) -> str:
    """Canonical HTTPS authority only. Never infer a QR destination from Host."""
    try:
        url = urlsplit(value)
        host = url.hostname or ""
        port = url.port
        if (
            url.scheme != "https"
            or not host
            or not value.isascii()
            or url.path not in ("", "/")
            or url.netloc.endswith(":")
            or len(value) > 300
            or any(c in value for c in "@?#%\\")
            or any(ord(c) <= 32 or ord(c) == 127 for c in value)
            or port == 0
        ):
            raise ValueError
        if ":" in host:
            host = f"[{ipaddress.IPv6Address(host)}]"
        elif not all(
            re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
            for label in host.split(".")
        ):
            raise ValueError
        return f"https://{host}" + (f":{port}" if port and port != 443 else "")
    except ValueError as exc:
        raise ConfigError(
            "--mobile-origin must be an HTTPS origin without credentials, path, query or fragment"
        ) from exc


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _registry_path(state: Path, origin: str) -> Path:
    # The private state directory identifies this host. A different relay,
    # HTTPS origin or direct address has its own grants and pinned identity.
    host = digest(json.dumps(["mobile-host-v1", origin]))
    index = state / "device-scopes.sqlite3"
    if index.is_symlink():
        raise ConfigError("Mobile device scope index must not be a symlink")
    prepare_private_database(index)
    with closing(sqlite3.connect(index)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("""CREATE TABLE IF NOT EXISTS hosts(
            host TEXT PRIMARY KEY, registry TEXT NOT NULL UNIQUE)""")
        db.execute(
            "INSERT INTO hosts VALUES(?,?) ON CONFLICT(host) DO NOTHING", (host, host)
        )
        registry = db.execute(
            "SELECT registry FROM hosts WHERE host=?", (host,)
        ).fetchone()[0]
        if not isinstance(registry, str) or not re.fullmatch(r"[0-9a-f]{64}", registry):
            raise ConfigError("Invalid mobile device registry reference")
        path = state / f"devices-{registry}.sqlite3"
        if path.is_symlink():
            raise ConfigError("Mobile device registry must not be a symlink")
        return path


def bearer(conn: HTTPConnection) -> str:
    header = conn.headers.get("authorization", "")
    if not re.fullmatch(r"Bearer [A-Za-z0-9_-]{43}", header):
        raise HTTPException(401, "Missing mobile credential")
    return header[7:]


@dataclass
class Invitation:
    id: str
    ticket: str
    deadline: float
    name: str = ""
    code: str = ""
    poll_hash: str = ""
    approved: bool = False


@dataclass(frozen=True)
class Device:
    id: str
    name: str
    created: int
    expires: int


class Devices:
    """All invitation transitions run without an await on the ASGI event loop."""

    def __init__(
        self,
        origin: str | None,
        profile: AgentProfile,
        directory: Path | None = None,
        *,
        channel: EncryptedMobile | None = None,
    ):
        self.channel = channel
        self.origin = channel.address if channel else mobile_origin(origin or "")
        self.profile = profile.name
        self.workspace = str(profile.workspace_path().resolve())
        # Session selection is separate from the device grant. Do not expose
        # local paths or configuration values in the phone's storage key.
        self.profile_id = digest(
            json.dumps(
                [
                    self.profile,
                    str(getattr(profile, "_source_dir", "")),
                    self.workspace,
                    profile.sessions.path,
                    profile.sessions.enabled,
                ]
            )
        )
        self.tools = sorted(profile.tools)
        state = directory or Path.home() / ".local" / "state" / "lingchat"
        if state.resolve().is_relative_to(Path(self.workspace)):
            raise ConfigError(
                "Mobile device registry must be outside the agent workspace"
            )
        state.mkdir(mode=0o700, parents=True, exist_ok=True)
        if state.is_symlink() or state.stat().st_mode & 0o077:
            raise ConfigError(
                "Use a private directory for LingChat devices (mode 0700)"
            )
        self.path = _registry_path(state, self.origin)
        prepare_private_database(self.path)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("""CREATE TABLE IF NOT EXISTS devices(
                id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL,
                expires INTEGER NOT NULL, token_hash TEXT UNIQUE NOT NULL)""")
            if "hybrid" not in {
                row[1] for row in db.execute("PRAGMA table_info(devices)")
            }:
                db.execute(
                    "ALTER TABLE devices ADD COLUMN hybrid INTEGER NOT NULL DEFAULT 0"
                )
            db.execute("DELETE FROM devices WHERE expires<=?", (time.time(),))
            if channel:
                channel.load_identity(db)
        self.invitation: Invitation | None = None
        self.sockets: dict[WebSocket, str] = {}

    def transport(self, conn: HTTPConnection) -> bool:
        if self.channel:
            return conn.scope.get("lingchat.encrypted") is self.channel
        host = conn.headers.get("host", "").lower()
        origin = conn.headers.get("origin")
        return (
            conn.scope["scheme"] in ("https", "wss")
            and f"https://{host.removesuffix(':443')}" == self.origin
            and (origin is None or origin == self.origin)
        )

    def pending(self) -> Invitation | None:
        if self.invitation and self.invitation.deadline <= time.monotonic():
            self.invitation = None
        return self.invitation

    def start(self) -> dict[str, Any]:
        if self.channel and self.channel.relay_status not in (None, "online"):
            raise HTTPException(503, "Relay unavailable")
        secret = secrets.token_urlsafe(32)
        inv = Invitation(
            secrets.token_hex(16), digest(secret), time.monotonic() + PAIR_SECONDS
        )
        self.invitation = inv
        payload = json.dumps(
            {
                "type": self.channel.invite_type
                if self.channel
                else "lingchat-pair-v1",
                "origin": self.channel.pinned_origin if self.channel else self.origin,
                "ticket": secret,
            },
            separators=(",", ":"),
        )
        return {
            "id": inv.id,
            "qr": segno.make_qr(payload).png_data_uri(scale=6),
            "payload": payload,
            "expires_in": PAIR_SECONDS,
        }

    def summary(self) -> dict[str, int | None]:
        """Minimal owner-only sidebar data. No names, identifiers or invitations."""
        with closing(sqlite3.connect(self.path)) as db:
            count, first = db.execute(
                "SELECT COUNT(*),MIN(expires) FROM devices WHERE expires>?",
                (time.time(),),
            ).fetchone()
        return {"count": count, "next_expiry": first}

    def status(self) -> dict[str, Any]:
        inv = self.pending()
        with closing(sqlite3.connect(self.path)) as db:
            db.row_factory = sqlite3.Row
            rows = db.execute(
                "SELECT id,name,created,expires FROM devices WHERE expires>? ORDER BY created DESC",
                (time.time(),),
            )
            devices = [dict(row) for row in rows]
        return {
            "origin": self.channel.label if self.channel else self.origin,
            "relay_status": self.channel.relay_status if self.channel else None,
            "profile": self.profile,
            "workspace": self.workspace,
            "tools": self.tools,
            "devices": devices,
            "pending": None
            if not inv
            else {
                "id": inv.id,
                "name": inv.name,
                "code": inv.code,
                "approved": inv.approved,
                "expires_in": max(0, int(inv.deadline - time.monotonic())),
            },
        }

    def claim(self, ticket: str, name: str) -> dict[str, Any]:
        inv = self.pending()
        if (
            not inv
            or inv.name
            or not secrets.compare_digest(digest(ticket), inv.ticket)
        ):
            raise HTTPException(410, "Invitation expired or already used")
        poll = secrets.token_urlsafe(32)
        inv.name = name
        inv.code = f"{secrets.randbelow(1_000_000):06d}"
        inv.poll_hash = digest(poll)
        return {
            "poll": poll,
            "code": inv.code,
            "profile": self.profile,
            "expires_in": max(0, int(inv.deadline - time.monotonic())),
        }

    def decide(self, ident: str, code: str | None) -> None:
        inv = self.pending()
        if not inv or inv.id != ident:
            raise HTTPException(410, "No such invitation")
        if code is None:
            self.invitation = None
        elif not inv.name or inv.approved or inv.code != code:
            raise HTTPException(409, "No matching pending request")
        else:
            inv.approved = True

    def _claimed(self, poll: str) -> Invitation:
        inv = self.pending()
        if not inv or not secrets.compare_digest(digest(poll), inv.poll_hash):
            raise HTTPException(410, "Pairing declined, expired or already completed")
        return inv

    def withdraw(self, poll: str) -> None:
        self._claimed(poll)
        self.invitation = None

    def exchange(self, poll: str) -> dict[str, Any]:
        inv = self._claimed(poll)
        if not inv.approved:
            return {"pending": True}
        now = int(time.time())
        token = secrets.token_urlsafe(32)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                "INSERT INTO devices (id,name,created,expires,token_hash,hybrid) VALUES(?,?,?,?,?,?)",
                (
                    inv.id,
                    inv.name,
                    now,
                    now + DEVICE_SECONDS,
                    digest(token),
                    int(self.channel is not None),
                ),
            )
        self.invitation = None
        return {"token": token, "expires": now + DEVICE_SECONDS}

    def authenticate(self, conn: HTTPConnection) -> Device:
        if not self.transport(conn):
            raise HTTPException(403, "Use the configured HTTPS origin")
        token = bearer(conn)
        hybrid = bool(self.channel and conn.scope.get("lingchat.hybrid"))
        with closing(sqlite3.connect(self.path)) as db, db:
            row = db.execute(
                "SELECT id,name,created,expires,hybrid FROM devices WHERE token_hash=? AND expires>?",
                (digest(token), time.time()),
            ).fetchone()
            if not row or (row[4] and not hybrid):
                raise HTTPException(401, "Device expired or revoked")
            if hybrid and not row[4]:
                # Existing device, first authenticated v2 connection. From
                # now on, this grant may never be used over classical IK.
                db.execute("UPDATE devices SET hybrid=1 WHERE id=?", (row[0],))
        return Device(*row[:4])

    async def revoke(self, ident: str) -> None:
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("DELETE FROM devices WHERE id=?", (ident,))
        sockets = [ws for ws, owner in self.sockets.items() if owner == ident]
        for ws in sockets:
            ws.state.revoked = True
        await asyncio.gather(
            *(ws.close(code=4401) for ws in sockets), return_exceptions=True
        )
