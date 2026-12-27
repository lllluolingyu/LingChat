import { test } from 'node:test';
import assert from 'node:assert/strict';
import Noise from 'noise-handshake';
import Cipher from 'noise-handshake/cipher.js';
import {
  connection,
  disconnect,
  pauseConnection,
  resumeConnection,
} from '../src/connection.ts';
import { AppActivity } from '../src/activity.ts';
import { ChatCache } from '../src/chat-cache.ts';
import { modelRequest } from '../src/models.ts';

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

test('an encrypted model confirmation is never reused on a new viewer', (t) => {
  const { link, accept, sent } = fixture(t);
  const channel = connection(link);
  const first = channel.chat('first');
  const { receive, send } = accept();
  const { id } = receive();
  const picker = {
    names: ['quick', 'review'],
    name: 'quick',
    model: 'small',
    backend: 'openai',
    efforts: [],
    effort: null,
  };
  const change = modelRequest(picker, { kind: 'model', name: 'review', confirmed: true });
  first.sendFrame(change);
  assert.deepEqual(receive(), { id, frame: change });
  first.close();
  assert.deepEqual(receive(), { id, detach: true });
  const next = channel.chat('second');
  const viewer = receive();
  assert.equal(viewer.session, 'second');
  const frames = [];
  next.onmessage = (e) => frames.push(JSON.parse(e.data));
  send({ id, frame: { type: 'model_state', picker: { ...picker, name: 'review' } } });
  const hello = { type: 'hello', can_select_model: true, picker };
  send({ id: viewer.id, frame: hello });
  assert.deepEqual(frames, [hello]);
  assert.equal(sent.length, 0);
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

test('never trust unencrypted close codes, retry writes or retain a disconnected channel', async (t) => {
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

test('a short trip away preserves one handshake, viewer, and streaming turn', async (t) => {
  const { opened, link, sent, accept } = fixture(t);
  const activity = new AppActivity('active');
  const stream = connection(link);
  const viewer = stream.chat('active');
  const { receive, send } = accept();
  const { id } = receive();
  const frames = [];
  viewer.onmessage = (e) => frames.push(JSON.parse(e.data).text);
  send({ id, frame: { type: 'text', text: 'before' } });
  activity.change('background', 100);
  const quick = activity.change('active', 500);
  assert.ok(resumeConnection(link, quick, assert.fail));
  assert.equal(sent.length, 0);
  activity.change('background', 1000);
  send({ id, frame: { type: 'text', text: 'during' } });
  const later = activity.change('active', 6500);
  let identity;
  assert.ok(
    resumeConnection(link, later, (me) => {
      identity = me;
    }),
  );
  const probe = receive();
  assert.equal(probe.method, 'GET');
  assert.equal(probe.path, '/me');
  send({ id: probe.id, status: 200, data: { profile_id: 'daily' } });
  send({ id, frame: { type: 'text', text: 'after' } });
  await Promise.resolve();
  assert.equal(identity.profile_id, 'daily');
  assert.equal(connection(link), stream);
  assert.deepEqual(frames, ['before', 'during', 'after']);
  assert.equal(opened.length, 1);
  assert.equal(sent.length, 0);
  activity.dispose();
});

test('resume only checks an existing idle channel and honors authenticated revocation', async (t) => {
  const { link, opened, sent, accept } = fixture(t);
  assert.equal(resumeConnection(link, 5000, assert.fail), false);
  assert.equal(opened.length, 0);
  const stream = connection(link);
  const pending = stream.request(
    { path: '/inbox', method: 'GET' },
    new AbortController().signal,
  );
  const { send, receive } = accept();
  const { id } = receive();
  assert.ok(resumeConnection(link, 5000, assert.fail));
  assert.equal(sent.length, 0);
  send({ id, status: 200, data: {} });
  await pending;
  let expired = false;
  resumeConnection(link, 5000, (me) => {
    expired = me === undefined;
  });
  send({ id: receive().id, status: 401 });
  await Promise.resolve();
  assert.ok(expired);
  assert.equal(opened.length, 1);
});

test('rapid switches abandon a pending probe without closing the idle socket', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { link, opened, accept } = fixture(t);
  const channel = connection(link);
  const { receive, send } = accept();
  resumeConnection(link, 31_900, assert.fail);
  const first = receive();
  pauseConnection(link);
  await Promise.resolve();
  t.mock.timers.tick(5000);
  send({ id: first.id, status: 401 });
  assert.equal(connection(link), channel);
  assert.equal(opened.length, 1);
  resumeConnection(link, 299_999, assert.fail);
  assert.equal(receive().path, '/me');
  pauseConnection(link);
});

test('a silent stale channel retires without resending any in-flight message', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { link, opened, sent, accept } = fixture(t);
  const chat = connection(link).chat('active');
  let closed;
  chat.onclose = (event) => {
    closed = event.code;
  };
  const { receive } = accept();
  receive();
  chat.sendFrame({ type: 'user', text: 'once' });
  receive();
  resumeConnection(link, 5000, assert.fail);
  assert.equal(receive().path, '/me');
  const poll = connection(link).request(
    { method: 'GET', path: '/inbox' },
    new AbortController().signal,
  );
  assert.equal(receive().path, '/inbox');
  t.mock.timers.tick(5000);
  await assert.rejects(poll);
  assert.equal(closed, 1006);
  assert.ok(opened[0].closed);
  assert.equal(sent.length, 0);
  assert.equal(opened.length, 1);
});

test('a late resume check cannot disconnect an active stream or a replacement channel', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { link, opened, accept } = fixture(t);
  const channel = connection(link);
  channel.chat('active');
  const { send, receive } = accept();
  const { id } = receive();
  resumeConnection(link, 5000, assert.fail);
  const probe = receive();
  send({ id, frame: { type: 'text', text: 'still streaming' } });
  t.mock.timers.tick(5000);
  send({ id: probe.id, status: 401 });
  await Promise.resolve();
  assert.equal(connection(link), channel);
  resumeConnection(link, 6000, assert.fail);
  assert.equal(receive().path, '/me');
  disconnect(link);
  const next = connection(link);
  t.mock.timers.tick(5000);
  assert.equal(connection(link), next);
  assert.equal(opened.length, 2);
  assert.ok(!opened[1].closed);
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

test('a timed-out preload never interrupts chat or consumes a newer request', async (t) => {
  const { link, accept, opened } = fixture(t);
  const c = connection(link);
  const viewer = c.chat('active');
  const { receive, send } = accept();
  const chat = receive();
  const abort = new AbortController();
  const list = c.request({ method: 'GET', path: '/sessions' }, abort.signal);
  const stale = receive();
  abort.abort();
  await assert.rejects(list);
  const next = c.request({ method: 'GET', path: '/sessions' }, new AbortController().signal);
  const fresh = receive();
  send({ id: stale.id, status: 200, data: 'stale' });
  send({ id: fresh.id, status: 200, data: 'fresh' });
  assert.equal((await next).data, 'fresh');
  assert.equal(opened.length, 1);
  viewer.sendFrame({ type: 'stop' });
  assert.deepEqual(receive(), { id: chat.id, frame: { type: 'stop' } });
});

test('chat remembers a reading position only over a verified prefix', () => {
  const cache = new ChatCache();
  const frame = {
    type: 'hello',
    session: 's',
    title: 'Planning',
    history: { messages: [{ role: 'user', text: 'Hi' }] },
  };
  cache.merge(frame);
  cache.scroll('s', 100);
  cache.merge({ ...frame, history: { offset: 1, messages: [] } });
  assert.equal(cache.get('s').offsetY, 100);
  assert.equal(cache.get('s').title, 'Planning');
  cache.merge(frame);
  assert.equal(cache.get('s').offsetY, undefined);
});
