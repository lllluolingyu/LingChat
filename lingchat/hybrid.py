"""Version 2 mobile handshake. Only library Noise transport keys encrypt chat.

The phone's ephemeral ML-KEM key and the encapsulation travel in Noise IK.
Bind a fresh NNpsk0 to that transcript. The host signs the transcript and its
first NNpsk0 message before the phone releases any credentials. The signing
key is pinned alongside the existing IK identity. See docs/mobile-security.md.
"""

from __future__ import annotations

import hashlib
import sqlite3

from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA65PrivateKey
from cryptography.hazmat.primitives.asymmetric.mlkem import MLKEM768PublicKey
from noise.connection import NoiseConnection
from websockets.asyncio.connection import Connection

CONTEXT = b"LingChat mobile v2"
PREFIX = b"LC2"
PUBLIC_BYTES = 1184


def load_signer(db: sqlite3.Connection) -> tuple[MLDSA65PrivateKey, str]:
    # One identity per existing private registry. Never regenerate a corrupt
    # seed silently. A missing or changed pin must fail on paired phones.
    db.execute(
        "CREATE TABLE IF NOT EXISTS mobile_signer (id INTEGER PRIMARY KEY, seed BLOB NOT NULL)"
    )
    row = db.execute("SELECT seed FROM mobile_signer WHERE id=1").fetchone()
    if row is None:
        seed = MLDSA65PrivateKey.generate().private_bytes_raw()
        db.execute("INSERT OR IGNORE INTO mobile_signer VALUES(1,?)", (seed,))
        row = db.execute("SELECT seed FROM mobile_signer WHERE id=1").fetchone()
    signer = MLDSA65PrivateKey.from_seed_bytes(row[0])
    pin = hashlib.sha256(signer.public_key().public_bytes_raw()).hexdigest()
    return signer, pin


async def upgrade(
    ws: Connection,
    ik: NoiseConnection,
    signer: MLDSA65PrivateKey,
    hello: bytes,
) -> NoiseConnection:
    if not hello.startswith(PREFIX) or len(hello) != len(PREFIX) + PUBLIC_BYTES:
        raise ValueError
    ephemeral = MLKEM768PublicKey.from_public_bytes(hello[len(PREFIX) :])
    secret, ciphertext = ephemeral.encapsulate()
    public = signer.public_key().public_bytes_raw()
    await ws.send(bytes(ik.write_message(PREFIX + ciphertext + public)))

    transcript = ik.get_handshake_hash()
    session = NoiseConnection.from_name(b"Noise_NNpsk0_25519_ChaChaPoly_BLAKE2b")
    session.set_as_initiator()
    session.set_prologue(transcript)
    session.set_psks(secret)
    session.start_handshake()
    first = bytes(session.write_message())
    proof = signer.sign(transcript + first, CONTEXT)
    # Send both server frames back to back. No extra network round trip.
    await ws.send(ik.encrypt(first + proof))
    reply = await ws.recv()
    if (
        not isinstance(reply, bytes)
        or len(reply) != 64
        or session.read_message(ik.decrypt(reply))
        or not session.handshake_finished
    ):
        raise ValueError
    return session
