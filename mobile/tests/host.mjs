import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import Noise from 'noise-handshake';
import Cipher from 'noise-handshake/cipher.js';

export function host() {
  const ik = new Noise('IK', false);
  ik.initialise(Buffer.alloc(0));
  const signing = ml_dsa65.keygen();
  const pin = ik.s.publicKey.toString('hex');
  const signingPin = createHash('sha256').update(signing.publicKey).digest('hex');
  function respond(hello, socket, sent, options = {}) {
    const offer = ik.recv(hello);
    assert.equal(offer.length, 1187);
    assert.equal(offer.subarray(0, 3).toString(), 'LC2');
    assert.equal(sent.length, 0);
    const { cipherText, sharedSecret } = ml_kem768.encapsulate(offer.subarray(3));
    socket.deliver(ik.send(Buffer.concat([Buffer.from('LC2'), cipherText, signing.publicKey])));
    assert.equal(sent.length, 0);
    const channel = new Noise('NNpsk0', true, undefined, { psk: sharedSecret });
    channel.initialise(ik.hash);
    const message = channel.send();
    const proof = ml_dsa65.sign(Buffer.concat([ik.hash, message]), signing.secretKey, {
      context: Buffer.from('LingChat mobile v2'),
    });
    if (options.invalid) proof[0] ^= 1;
    socket.deliver(new Cipher(ik.tx).encrypt(Buffer.concat([message, proof])));
    if (socket.closed) return;
    const reply = new Cipher(ik.rx).decrypt(sent.shift());
    assert.equal(channel.recv(reply).length, 0);
    assert.ok(channel.complete);
    return channel;
  }
  return { pin, signingPin, pins: pin + '.' + signingPin, respond };
}
