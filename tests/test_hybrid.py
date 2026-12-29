"""Credential-preserving migration and desktop-to-mobile wire compatibility."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import shutil
import sqlite3
import time
from contextlib import closing
from pathlib import Path

import pytest
from fastapi import HTTPException
from starlette.requests import HTTPConnection

from lingchat.devices import Devices, _registry_path, digest
from lingchat.encrypted import _Channel
from lingchat.wifi import Wifi
from tests.test_auth import _write_profile
from tests.test_wifi import ADDRESS

MOBILE = Path(__file__).parents[1] / "mobile"


def test_old_grant_upgrades_once_and_preserves_expiry(tmp_path: Path) -> None:
    from lingcore.config import AgentProfile

    profile = AgentProfile.load(_write_profile(tmp_path, []))
    directory = tmp_path / "devices"
    directory.mkdir(mode=0o700)
    token = "x" * 43
    expires = int(time.time()) + 3600
    with closing(sqlite3.connect(_registry_path(directory, ADDRESS))) as db, db:
        db.execute("""CREATE TABLE devices(
            id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL,
            expires INTEGER NOT NULL, token_hash TEXT UNIQUE NOT NULL)""")
        db.execute(
            "INSERT INTO devices VALUES(?,?,?,?,?)",
            ("phone", "Old", 1, expires, digest(token)),
        )
    wifi = Wifi(ADDRESS)
    grants = Devices(None, profile, directory, channel=wifi)
    scope = {
        "type": "http",
        "headers": [(b"authorization", b"Bearer " + token.encode())],
        "lingchat.encrypted": wifi,
    }
    legacy = HTTPConnection(scope)
    current = HTTPConnection({**scope, "lingchat.hybrid": True})
    assert grants.summary() == {"count": 1, "next_expiry": expires}
    assert grants.authenticate(legacy).expires == expires
    assert grants.authenticate(current).id == "phone"
    restarted = Wifi(ADDRESS)
    grants = Devices(None, profile, directory, channel=restarted)
    assert restarted.pinned_origin == wifi.pinned_origin
    scope["lingchat.encrypted"] = restarted
    with pytest.raises(HTTPException) as rejected:
        grants.authenticate(legacy)
    assert rejected.value.status_code == 401
    assert (
        grants.authenticate(HTTPConnection({**scope, "lingchat.hybrid": True})).expires
        == expires
    )


@pytest.mark.skipif(
    not shutil.which("node")
    or not (MOBILE / "node_modules/@noble/post-quantum").is_dir(),
    reason="Install the mobile development dependencies to test both implementations",
)
async def test_mobile_wire_interoperability() -> None:
    """Actual TypeScript client against Python, no network or device secrets."""
    wifi = Wifi(ADDRESS)
    with closing(sqlite3.connect(":memory:")) as db, db:
        wifi.load_identity(db)
    node = await asyncio.create_subprocess_exec(
        "node",
        "--experimental-strip-types",
        "tests/interop.mjs",
        cwd=MOBILE,
        env={"PATH": os.environ["PATH"]},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        limit=200_000,
    )
    assert node.stdin and node.stdout
    writer, reader = node.stdin, node.stdout

    class Pipe:
        async def recv(self) -> bytes:
            line = await reader.readline()
            record = base64.b64decode(line.strip(), validate=True)
            assert record and b"t" * 43 not in record
            return record

        async def send(self, packet: bytes) -> None:
            writer.write(base64.b64encode(packet) + b"\n")
            await writer.drain()

    try:
        async with asyncio.timeout(10):
            writer.write(wifi.pinned_origin.encode() + b"\n")
            channel = _Channel(Pipe())
            await channel.handshake(wifi._key, wifi._signer)
            assert channel.hybrid
            assert json.loads(await channel.read()) == {
                "token": "t" * 43,
                "method": "GET",
                "path": "/me",
            }
            await channel.write(b"hi!" * 24000)
            assert (await channel.read()).decode() == "手机" * 16000
            writer.close()
            assert await node.wait() == 0
    finally:
        writer.close()
        if node.returncode is None:
            node.kill()
            await node.wait()


def test_corrupt_signer_never_changes_identity_or_downgrades(tmp_path: Path) -> None:
    from lingcore.config import AgentProfile
    from lingcore.errors import ConfigError

    profile = AgentProfile.load(_write_profile(tmp_path, []))
    directory = tmp_path / "private"
    grants = Devices(None, profile, directory, channel=Wifi(ADDRESS))
    assert grants.path.stat().st_mode & 0o077 == 0
    with closing(sqlite3.connect(grants.path)) as db, db:
        db.execute("UPDATE mobile_signer SET seed=?", (b"broken-secret",))
    with pytest.raises(ConfigError, match="signing identity") as error:
        Devices(None, profile, directory, channel=Wifi(ADDRESS))
    assert "broken-secret" not in str(error.value)
    with closing(sqlite3.connect(grants.path)) as db:
        assert db.execute("SELECT seed FROM mobile_signer").fetchone() == (
            b"broken-secret",
        )
