// Offline peer for tests/test_hybrid.py. The pipes carry the real wire frames.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { encryptedSocket } from '../src/encrypted.ts';

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const origin = (await lines.next()).value;
let transport;
globalThis.WebSocket = class {
  constructor() {
    transport = this;
  }
  send(data) {
    process.stdout.write(Buffer.from(data).toString('base64') + '\n');
  }
  close() {
    throw new Error('Unexpected close during interop');
  }
};
const phone = encryptedSocket({ origin, token: 't'.repeat(43) }, { method: 'GET', path: '/me' });
let received;
phone.onmessage = (message) => {
  received = message.data;
};
transport.onopen();
for (let n = 0; n < 4; n++) {
  const line = await lines.next();
  assert.ok(!line.done);
  transport.onmessage({ data: Uint8Array.from(Buffer.from(line.value, 'base64')).buffer });
}
assert.equal(received, 'hi!'.repeat(24000));
phone.send('手机'.repeat(16000));
