# Mobile security and upgrades

**Update the computer before the phone.** Direct Wi-Fi and relay use
the same version 2 end-to-end channel. The relay still routes opaque
frames and needs no key change. A new pairing uses the usual QR scan and
six-digit comparison. The app sends no extra requests to a model.

## Which connections change

| Connection or credential | Handling |
| --- | --- |
| New Wi-Fi or relay pairing | The invitation pins the computer's X25519 public key and the SHA-256 fingerprint of its ML-DSA-65 public key. Both checks must succeed. |
| Existing Wi-Fi or relay pairing | On the first successful upgrade, the app authenticates the new signing identity through the previously pinned X25519 channel, then saves the second pin in [SecureStore](https://docs.expo.dev/versions/latest/sdk/securestore/). This first enrollment relies on the old classical trust. To establish both pins out of band, revoke and pair again. |
| Old phone with an existing grant | The computer accepts the old channel until that device first authenticates over v2, expires or is revoked. The transition is stored per grant. A legacy channel cannot pair a new phone or authenticate an upgraded grant. |
| Updated phone with an old computer | Connection fails before sending the device credential. Update the computer. A pin mismatch or failed save also stops the connection. |
| Private HTTPS proxy | TLS remains the responsibility of the operating system and proxy operator. This mode uses HTTPS and WSS with its own grant. |
| Browser, device and relay access tokens | These are 32-byte random bearer secrets. Keep them private. Existing grants keep their original expiry and revocation controls. |
| Provider login, third-party CLIs, certificates and signing keys | The issuing service or operator controls these keys. This change leaves those protocols and trust stores intact. |

**Scope.** The device registry belongs to the computer and mobile
address. A grant follows profile changes at that address. **Devices** shows
the active count and next expiry in the desktop sidebar. Check the full list
there before switching profiles. Revocation closes attached phone viewers.
It does not undo a command or cancel a schedule already accepted.

## What happens on the wire

The Python implementation is in [hybrid.py](../lingchat/hybrid.py) and
the phone implementation is in [hybrid.ts](../mobile/src/hybrid.ts). They
use [cryptography](https://cryptography.io/en/latest/hazmat/primitives/asymmetric/mlkem/),
[@noble/post-quantum](https://github.com/paulmillr/noble-post-quantum)
and the [Noise protocol libraries](https://noiseprotocol.org/noise.html).
The KEM uses [ML-KEM-768](https://csrc.nist.gov/pubs/fips/203/final)
and the host signs with [ML-DSA-65](https://csrc.nist.gov/pubs/fips/204/final).

1. The phone opens the existing pinned `Noise_IK_25519_ChaChaPoly_BLAKE2b`
   handshake. Its initial payload contains `LC2` and a fresh ephemeral
   ML-KEM-768 public key.
2. The computer encapsulates to that key. Its IK response contains `LC2`,
   the encapsulation ciphertext and its ML-DSA-65 public key. The phone
   checks the public key against its pin.
3. The computer starts `Noise_NNpsk0_25519_ChaChaPoly_BLAKE2b` with the
   KEM shared secret as the PSK and the completed IK handshake hash as
   the prologue. It signs the IK hash followed by the first NNpsk0
   message with context `LingChat mobile v2`. It sends that message and
   signature together inside IK immediately after its first response.
4. The phone checks the signature, decapsulates and completes NNpsk0,
   returning the reply inside IK. Application traffic, including device
   tokens, uses only the new transport ciphers. The two server frames
   travel back to back. The extra key material increases handshake size
   and local computation without adding a user action or another round trip.

The computer keeps the static IK private key and signing seed in the
address-specific database under `~/.local/state/lingchat/`, outside the
workspace. Protect that directory and any backups. The phone generates a
fresh KEM key pair per connection. The route, timing and traffic size remain
visible to a relay. Endpoint compromise, backups, historical v1 traffic and
third-party model connections are outside the channel's protection.

This protocol composition is specific to LingChat. The NIST standards
cover the individual algorithms. The composition has not had independent
cryptographic review. Avoid treating it as a certification or a guarantee
for the entire deployment.

## Offline checks

From LingChat, with the Python and mobile development dependencies installed,
run `uv run pytest -q tests/test_hybrid.py tests/test_wifi.py tests/test_relay.py`
and `cd mobile && npm run typecheck && npm test`. The interoperability test
connects the TypeScript client to the Python implementation through local
pipes. It skips when Node or the mobile dependencies are missing. No
existing device, provider key, relay or live profile is needed.
