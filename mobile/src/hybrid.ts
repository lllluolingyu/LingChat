import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import Noise from 'noise-handshake';
import Cipher from 'noise-handshake/cipher.js';
import { channelTarget, type Link } from './protocol.ts';

const prefix = utf8ToBytes('LC2');
const context = utf8ToBytes('LingChat mobile v2');
const ciphertextLength = 1088;
const publicLength = 1952;
const signatureLength = 3309;

// Only a previously saved link may enroll a second pin via its trusted IK
// identity. A scanned invitation must carry both pins from the start.
const saved = new WeakMap<Link, (updated: Link) => void>();
export function migrateSavedLink(link: Link, persist: (updated: Link) => void) {
  const target = channelTarget(link.origin);
  if (target && !target.signingPin) saved.set(link, persist);
}

function bind(link: Link, pin: string) {
  const expected = channelTarget(link.origin)?.signingPin;
  if (expected) {
    if (pin !== expected) throw new Error('Computer identity changed');
    return;
  }
  const persist = saved.get(link);
  if (!persist) throw new Error('Missing linked computer identity');
  const origin = link.origin + '.' + pin;
  persist({ ...link, origin });
  link.origin = origin;
  saved.delete(link);
}

// Mirror lingchat/hybrid.py. The desktop initiates the second handshake in
// its first flight. Only the resulting NNpsk0 keys can carry credentials.
export function handshake(link: Link) {
  const target = channelTarget(link.origin);
  if (!target || (!target.signingPin && !saved.has(link))) throw new Error('Missing pin');
  const ik = new Noise('IK', true);
  ik.initialise(new Uint8Array(), hexToBytes(target.pin));
  const ephemeral = ml_kem768.keygen();
  let proof: { ciphertext: Uint8Array; publicKey: Uint8Array; pin: string } | undefined;
  function clear() {
    ephemeral.secretKey.fill(0);
    ik.tx?.fill(0);
    ik.rx?.fill(0);
    proof = undefined;
  }
  return {
    clear,
    hello: () => ik.send(concatBytes(prefix, ephemeral.publicKey)),
    receive(data: Uint8Array) {
      if (!proof) {
        if (data.length !== 48 + prefix.length + ciphertextLength + publicLength) throw new Error();
        const response = ik.recv(data);
        if (!ik.complete || !prefix.every((b, i) => response[i] === b)) throw new Error();
        const publicKey = response.subarray(prefix.length + ciphertextLength);
        const pin = bytesToHex(sha256(publicKey));
        if (target.signingPin && pin !== target.signingPin) throw new Error();
        proof = {
          ciphertext: response.subarray(prefix.length, prefix.length + ciphertextLength),
          publicKey,
          pin,
        };
        return;
      }
      if (data.length !== 16 + 48 + signatureLength) throw new Error();
      const signed = new Cipher(ik.rx).decrypt(data);
      const first = signed.subarray(0, 48);
      if (
        !ml_dsa65.verify(signed.subarray(48), concatBytes(ik.hash, first), proof.publicKey, {
          context,
        })
      )
        throw new Error();
      const psk = ml_kem768.decapsulate(proof.ciphertext, ephemeral.secretKey);
      try {
        const session = new Noise('NNpsk0', false, undefined, { psk });
        session.initialise(ik.hash);
        if (session.recv(first).length) throw new Error();
        const reply = new Cipher(ik.tx).encrypt(session.send());
        if (!session.complete) throw new Error();
        bind(link, proof.pin);
        return { reply, rx: new Cipher(session.rx), tx: new Cipher(session.tx) };
      } finally {
        psk.fill(0);
        clear();
      }
    },
  };
}
