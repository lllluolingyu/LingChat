import { test } from 'node:test';
import assert from 'node:assert/strict';
import Noise from 'noise-handshake';
import Cipher from 'noise-handshake/cipher.js';
import { encryptedSocket } from '../src/encrypted.ts';

function setup(t, relay = false) {
  const real = globalThis.WebSocket;
  t.after(() => {
    globalThis.WebSocket = real;
  });
  let socket;
  const sent = [];
  globalThis.WebSocket = class {
    constructor(...options) {
      assert.deepEqual(options, [
        relay ? 'wss://relay.example.org/relay/v1' : 'ws://192.168.1.9:8765/api/mobile/v1/wifi',
      ]);
      socket = this;
    }
    send(data) {
      sent.push(Buffer.from(data));
    }
    close() {
      this.closed = true;
    }
    deliver(bytes) {
      this.onmessage({ data: Uint8Array.from(bytes).buffer });
    }
  };
  const server = new Noise('IK', false);
  const route = 'r'.repeat(43);
  const base = relay
    ? 'lingchat-relay://relay.example.org/' + route
    : 'lingchat-wifi://192.168.1.9:8765';
  const origin = base + '/' + server.s.publicKey.toString('hex');
  const token = 't'.repeat(43);
  const client = encryptedSocket({ origin, token }, { method: 'WS', path: '/ws' });
  server.initialise(Buffer.alloc(0));
  socket.onopen();
  if (relay) assert.equal(sent.shift().toString(), 'join ' + route);
  assert.equal(sent.length, 1);
  assert.equal(server.recv(sent.shift()).length, 0);
  return { server, socket, sent, client, token };
}

test('relay sees only a routing message and Noise frames, never the mobile credential', (t) => {
  const { server, socket, sent, token } = setup(t, true);
  assert.equal(sent.length, 0);
  socket.deliver(server.send());
  const record = sent.shift();
  assert.equal(record.includes(token), false);
  assert.equal(JSON.parse(new Cipher(server.rx).decrypt(record).subarray(1)).token, token);
});

test('Wi-Fi sends no request if the server cannot complete the pinned handshake', (t) => {
  const { socket, sent } = setup(t);
  socket.deliver(new Uint8Array(48));
  assert.equal(socket.closed, true);
  assert.deepEqual(sent, []);
});

test('Wi-Fi request and multi-record chat work in both directions', (t) => {
  const { server, socket, sent, client, token } = setup(t);
  socket.deliver(server.send());
  const receive = new Cipher(server.rx);
  const send = new Cipher(server.tx);
  const request = receive.decrypt(sent.shift());
  assert.equal(request[0], 1);
  assert.deepEqual(JSON.parse(request.subarray(1)), { method: 'WS', path: '/ws', token });
  const text = JSON.stringify({ text: '你好 👋'.repeat(12000) });
  client.send(text);
  assert.ok(sent.length > 1);
  const parts = sent.map((record) => receive.decrypt(record));
  assert.equal(Buffer.concat(parts.map((p) => p.subarray(1))).toString(), text);
  const messages = [];
  client.onmessage = (e) => messages.push(e.data);
  for (let i = 0; i < parts.length; i++) {
    assert.equal(parts[i][0], Number(i === parts.length - 1));
    assert.equal(messages.length, 0);
    socket.deliver(send.encrypt(parts[i]));
  }
  assert.deepEqual(messages, [text]);
});
