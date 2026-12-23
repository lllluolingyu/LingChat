import { test } from 'node:test';
import assert from 'node:assert/strict';
import Noise from 'noise-handshake';
import Cipher from 'noise-handshake/cipher.js';
import { connection, disconnect } from '../src/connection.ts';
import { ChatCache } from '../src/chat-cache.ts';

function fixture(t) {
  const server = new Noise('IK', false);
  server.initialise(Buffer.alloc(0));
  const real = globalThis.WebSocket;
  const sent = [],
    opened = [];
  globalThis.WebSocket = class {
    static OPEN = 1;
    constructor() {
      opened.push(this);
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
  const link = {
    origin:
      'lingchat-relay://relay.example.org/' +
      'r'.repeat(43) +
      '/' +
      server.s.publicKey.toString('hex'),
    token: 't'.repeat(43),
  };
  t.after(() => {
    disconnect(link);
    globalThis.WebSocket = real;
  });
  function accept() {
    const socket = opened[0];
    socket.onopen();
    assert.equal(sent.shift().toString(), 'join ' + 'r'.repeat(43));
    server.recv(sent.shift());
    assert.equal(sent.length, 0);
    socket.deliver(server.send());
    const rx = new Cipher(server.rx);
    const tx = new Cipher(server.tx);
    return {
      receive: () => {
        const chunks = [];
        while (true) {
          const part = rx.decrypt(sent.shift());
          chunks.push(Buffer.from(part.subarray(1)));
          if (part[0]) return JSON.parse(Buffer.concat(chunks).toString());
        }
      },
      send: (message) =>
        socket.deliver(tx.encrypt(Buffer.from('\x01' + JSON.stringify(message)))),
    };
  }
  return { opened, link, sent, accept };
}

test('one encrypted channel handles refresh, detach and reattach without crossing viewers', async (t) => {
  const { opened, link, accept } = fixture(t);
  const c = connection(link);
  const get = (path) =>
    connection(link).request({ path, method: 'GET' }, new AbortController().signal);
  const boot = get('/bootstrap');
  const { receive, send } = accept();
  const first = receive();
  assert.equal(first.token, link.token);
  assert.equal(first.mux, 1);
  send({ id: first.id, status: 200, data: { ok: true } });
  assert.deepEqual((await boot).data, { ok: true });
  const a = c.chat(null);
  const v1 = receive();
  a.close();
  assert.deepEqual(receive(), { id: v1.id, detach: true });
  const b = c.chat('abc', 'cursor');
  const v2 = receive();
  assert.equal(v2.cursor, 'cursor');
  const seen = [];
  b.onmessage = (e) => seen.push(JSON.parse(e.data));
  const inbox = get('/inbox');
  const poll = receive();
  send({ id: v1.id, frame: { type: 'old' } });
  send({ id: v2.id, frame: { type: 'hello' } });
  send({ id: poll.id, status: 200, data: [] });
  assert.deepEqual(await inbox.then((r) => r.data), []);
  assert.deepEqual(seen, [{ type: 'hello' }]);
  b.send(JSON.stringify({ type: 'stop' }));
  assert.deepEqual(receive(), { id: v2.id, frame: { type: 'stop' } });
  assert.equal(opened.length, 1);
  let close;
  b.onclose = (e) => {
    close = e.code;
  };
  send({ id: v2.id, closed: 4401 });
  assert.equal(close, 4401);
});

test('a photo spans multiple relay records and stays on its original chat', (t) => {
  const { link, accept, sent } = fixture(t);
  const chat = connection(link).chat('example');
  const { receive } = accept();
  const { id } = receive();
  const data = Buffer.alloc(310_000, 42).toString('base64');
  const frame = { type: 'user', text: '', attachments: [{ name: '测试.jpg', data }] };
  chat.sendFrame(frame);
  assert.ok(sent.length > 4);
  assert.deepEqual(receive(), { id, frame });
  chat.close();
  assert.throws(() => chat.sendFrame(frame), /closed/);
});

test('never trust unencrypted close codes, retry writes or retain a background connection', async (t) => {
  const { opened, link, accept, sent } = fixture(t);
  const c = connection(link);
  const chat = c.chat(null);
  let close;
  chat.onclose = (e) => {
    close = e.code;
  };
  const pending = c.request({ path: '/inbox', method: 'POST' }, new AbortController().signal);
  const { receive } = accept();
  receive();
  receive();
  opened[0].onclose({ code: 4401 });
  assert.equal(close, 1006);
  await assert.rejects(pending);
  assert.notEqual(connection(link), c);
  assert.equal(opened.length, 2);
  disconnect(link);
  assert.equal(sent.length, 0);
  assert.ok(opened[1].closed);
});

test('cached chat shows a local preview but only merges over the checked server prefix', () => {
  const cache = new ChatCache();
  const a = { role: 'user', text: 'Hello' };
  const b = { role: 'assistant', text: 'Hi' };
  const session = 'test';
  const hello = (messages, offset) =>
    cache.merge({ type: 'hello', session, history: { messages, offset, cursor: 'verified' } });
  hello([a], 0);
  cache.display(session, [a, b]);
  assert.deepEqual(cache.get(session).visible, [a, b]);
  const delta = hello([b], 1);
  assert.equal(delta.history.offset, 1);
  assert.deepEqual(delta.history.messages, [a, b]);
  assert.deepEqual(hello([b], 0).history.messages, [b]);
  assert.throws(() => hello([], 5));
  assert.equal(cache.get(session), undefined);
});

test('live replies and attachment labels count toward the chat cache limit', () => {
  const cache = new ChatCache();
  const session = 'large';
  const row = {
    role: 'user',
    text: '',
    attachments: [{ name: 'a.txt', kind: 'text', size: 9 }],
  };
  cache.merge({ type: 'hello', session, history: { messages: [row] } });
  assert.ok(cache.get(session));
  cache.display(session, [row, { role: 'assistant', text: 'x'.repeat(1_000_000) }]);
  assert.equal(cache.get(session), undefined);
});

test('history reads can finish while the same chat continues streaming', async (t) => {
  const { opened, link, accept } = fixture(t);
  const c = connection(link);
  const viewer = c.chat('current');
  const { receive, send } = accept();
  const chat = receive();
  const frames = [];
  viewer.onmessage = ({ data }) => frames.push(JSON.parse(data));
  const list = c.request({ path: '/sessions', method: 'GET' }, new AbortController().signal);
  const read = receive();
  assert.equal(read.path, '/sessions');
  send({ id: chat.id, frame: { type: 'text', text: 'First' } });
  send({ id: read.id, status: 200, data: { enabled: true, sessions: [{ id: 'current' }] } });
  assert.equal((await list).data.sessions[0].id, 'current');
  send({ id: chat.id, frame: { type: 'text', text: ' second' } });
  assert.deepEqual(
    frames.map((frame) => frame.text),
    ['First', ' second'],
  );
  assert.equal(opened.length, 1);
  viewer.sendFrame({ type: 'stop' });
  assert.deepEqual(receive(), { id: chat.id, frame: { type: 'stop' } });
});
