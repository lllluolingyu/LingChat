"""Independent mobile v2 peer used by the Wi-Fi and relay transport tests."""

from __future__ import annotations

import hashlib
import secrets
from collections.abc import Awaitable, Callable

from cryptography.hazmat.primitives.asymmetric.mldsa import MLDSA65PublicKey
from cryptography.hazmat.primitives.asymmetric.mlkem import MLKEM768PrivateKey
from noise.connection import Keypair, NoiseConnection


async def mobile_session(
    pins: str,
    send: Callable[[bytes], Awaitable[None]],
    recv: Callable[[], Awaitable[bytes]],
    *,
    legacy: bool = False,
) -> NoiseConnection:
    pin, signing_pin = pins.split(".")
    ik = NoiseConnection.from_name(b"Noise_IK_25519_ChaChaPoly_BLAKE2b")
    ik.set_as_initiator()
    ik.set_keypair_from_private_bytes(Keypair.STATIC, secrets.token_bytes(32))
    ik.set_keypair_from_public_bytes(Keypair.REMOTE_STATIC, bytes.fromhex(pin))
    ik.start_handshake()
    if legacy:
        await send(bytes(ik.write_message()))
        assert not ik.read_message(await recv())
        return ik

    ephemeral = MLKEM768PrivateKey.generate()
    hello = b"LC2" + ephemeral.public_key().public_bytes_raw()
    await send(bytes(ik.write_message(hello)))
    response = bytes(ik.read_message(await recv()))
    assert response.startswith(b"LC2")
    public = response[1091:]
    assert hashlib.sha256(public).hexdigest() == signing_pin
    transcript = ik.get_handshake_hash()
    signed = ik.decrypt(await recv())
    MLDSA65PublicKey.from_public_bytes(public).verify(
        signed[48:], transcript + signed[:48], b"LingChat mobile v2"
    )
    channel = NoiseConnection.from_name(b"Noise_NNpsk0_25519_ChaChaPoly_BLAKE2b")
    channel.set_as_responder()
    channel.set_psks(ephemeral.decapsulate(response[3:1091]))
    channel.set_prologue(transcript)
    channel.start_handshake()
    assert not channel.read_message(signed[:48])
    await send(ik.encrypt(bytes(channel.write_message())))
    return channel
