import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  invitation,
  socketOptions,
  reduce,
  empty,
  timeline,
  validLink,
  wifiTarget,
  relayTarget,
  serverLabel,
  eventReminder,
  sessionKey,
  commandHints,
  runsOnSelection,
} from '../src/protocol.ts';

test('only argument-free suggestions run on selection', () => {
  const commands = [
    { name: '/compare', completion: 'insert' },
    { name: '/compact', kind: 'session', completion: 'submit' },
    { name: '/status', kind: 'session' },
    { name: '/plan' },
    { name: '/work:hello', completion: 'submit' },
  ];
  for (const draft of ['/sta', '/COMPAc', '/work:h']) {
    assert.equal(runsOnSelection(commandHints(commands, draft)[0]), true);
  }
  assert.equal(runsOnSelection(commandHints(commands, '/compare')[0]), false);
  assert.equal(runsOnSelection(commandHints(commands, '/pl')[0]), false);
  assert.deepEqual(commandHints(commands, '/sta more'), []);
});

test('session controls are discoverable and plain status replies open a card', () => {
  const commands = ['/plan', '/today', '/status', '/compact'].map((name) => ({
    name,
    description: '',
  }));
  assert.deepEqual(
    commandHints(commands, '/').map((c) => c.name),
    ['/status', '/compact', '/plan'],
  );
  assert.equal(commandHints(commands, '/CO')[0].name, '/compact');
  assert.deepEqual(commandHints(commands, '/compact '), []);
  assert.deepEqual(commandHints(commands, 'hello /'), []);
  const sent = reduce(empty, { type: 'sent', command: '/status', text: '/status' });
  const shown = reduce(sent, { type: 'final', command: '/status', text: 'Context' });
  assert.equal(shown.status.text, 'Context');
  assert.equal(shown.rows, empty.rows);
  assert.equal(reduce(shown, { type: 'hello', history: { messages: [] } }).status, undefined);
});

test('the status card survives turn_end, dismisses independently and leaves the chat intact', () => {
  const chat = { ...empty, rows: [{ role: 'assistant', text: 'Hello' }] };
  const status = {
    tokens: 41752,
    max_tokens: 128000,
    input_tokens: 39739,
    cached_tokens: 39082,
  };
  const shown = reduce(
    reduce(chat, { type: 'final', command: '/status', text: 'usage', status }),
    { type: 'turn_end' },
  );
  assert.deepEqual(shown.status.data, status);
  const closed = reduce(shown, { type: 'dismiss_status' });
  assert.equal(closed.status, undefined);
  assert.equal(closed.rows, chat.rows);
  assert.deepEqual(
    reduce(closed, { type: 'final', command: '/compact', text: 'Done' }).rows.at(-1),
    { role: 'note', text: 'Done' },
  );
});

test('session selection is separate for every profile on a paired host', () => {
  const id = 'a'.repeat(32);
  assert.equal(sessionKey({ id }), 'session.' + id);
  const daily = sessionKey({ id, profile_id: 'b'.repeat(64) });
  assert.notEqual(daily, sessionKey({ id, profile_id: 'c'.repeat(64) }));
  assert.notEqual(daily, sessionKey({ id: 'd'.repeat(32), profile_id: 'b'.repeat(64) }));
});

const origin = 'https://home.example:8443';
const ticket = 'a'.repeat(43);
const code = (url = origin, extra = {}) =>
  JSON.stringify({ type: 'lingchat-pair-v1', origin: url, ticket, ...extra });

test('QR and pasted invitations must have the expected format and HTTPS authority', () => {
  assert.deepEqual(invitation(code()), { origin, ticket });
  for (const value of [
    'https://home.example/?token=abc',
    'http://localhost',
    'ftp://example.com',
    'https://x@y.test',
    'https://host#x',
    'https://host/path',
    'https://host:123456',
    'https://x.test?foo',
    'https://a b',
    'https://a..b',
    'https://x\\evil.com',
  ]) {
    assert.throws(() => invitation(code(value)));
  }
  assert.throws(() => invitation(code(origin, { ticket: 'short' })));
  assert.throws(() => invitation(code(origin, { type: 'other' })));
  assert.throws(() => invitation('{"ticket":'));
  assert.equal(validLink(null), false);
  assert.equal(validLink({ origin, token: ticket }), true);
});

test('Wi-Fi invites pin a key, tolerate iOS quotes and stay out of HTTPS transport', () => {
  const pin = 'ac'.repeat(32);
  const type = 'lingchat-pair-wifi-v2';
  const signingPin = 'cd'.repeat(32);
  for (const ip of ['192.168.2.9', '10.0.0.1', '172.16.9.9', '100.65.8.7']) {
    const url = 'lingchat-wifi://' + ip + ':8765/' + pin + '.' + signingPin;
    assert.throws(() => invitation(code(url.split('/').slice(0,-1).join('/') + '/' + pin, { type })));
    const smart = code(url, { type }).replace(/"([^"]*)"/g, '“$1”');
    assert.deepEqual(invitation(smart), { origin: url, ticket });
    assert.deepEqual(wifiTarget(url), { address: ip + ':8765', pin, signingPin });
    assert.throws(() => invitation(code(url)));
    assert.throws(() => socketOptions({ origin: url, token: ticket }, null));
  }
  for (const host of [
    '0.0.0.0',
    '127.0.0.1',
    '192.168.007.1',
    '8.8.8.8',
    '100.128.0.1',
    '10.1.1.256',
    'host.local',
  ]) {
    assert.throws(() => invitation(code('lingchat-wifi://' + host + ':8765/' + pin + '.' + signingPin, { type })));
  }
  assert.throws(() => invitation(code('ws://192.168.0.9:8765', { type })));
  assert.throws(() => invitation(code('lingchat-wifi://192.168.0.9:8765/', { type })));
});

test('a relay invite binds the WSS authority, opaque route and host pin', () => {
  const route = 'r'.repeat(43);
  const pin = 'ab'.repeat(32);
  const type = 'lingchat-pair-relay-v2';
  const signingPin = 'ab'.repeat(32);
  const url = (address) => 'lingchat-relay://' + address + '/' + route + '/' + pin + '.' + signingPin;
  for (const address of ['relay.example.org', '203.0.113.45:8443', '[2001:db8::1]']) {
    const origin = url(address);
    assert.deepEqual(invitation(code(origin, { type })), { origin, ticket });
    assert.deepEqual(relayTarget(origin), { address, route, pin, signingPin });
    assert.equal(serverLabel(origin), 'Relay · ' + address);
    assert.ok(validLink({ origin, token: ticket }));
    assert.throws(() => socketOptions({ origin, token: ticket }, null));
    assert.throws(() => invitation(code(origin)));
  }
  for (const bad of [
    'a@host',
    'host/path',
    'host?secret=1',
    'host:443',
    'host:65536',
    'host#fragment',
  ]) {
    assert.throws(() => invitation(code(url(bad), { type })));
  }
  for (const bad of [
    'ws://relay.example.org',
    url('host').slice(0, -1),
    url('host').replace(route, 'a'),
  ]) {
    assert.throws(() => invitation(code(bad, { type })));
  }
});

test('session socket uses TLS and keeps credentials out of URLs', () => {
  const link = { origin, token: ticket };
  const session = 'f'.repeat(32);
  const { url, headers } = socketOptions(link, session);
  assert.equal(url, 'wss://home.example:8443/api/mobile/v1/ws?session=' + session);
  assert.equal(headers.Authorization, 'Bearer ' + ticket);
  assert.equal(headers.origin, origin);
  assert.throws(() => socketOptions(link, 'not-a-session'));
  assert.throws(() => socketOptions({ origin: 'http://host', token: ticket }, null));
});

test('locally sent text and streamed reply match the restored chat', () => {
  const live = [
    { type: 'hello', history: { messages: [] } },
    { type: 'sent', text: 'Hi' },
    { type: 'text', text: 'He' },
    { type: 'text', text: 'llo' },
    { type: 'final', text: 'Hello' },
    { type: 'turn_end' },
  ].reduce(reduce, empty);
  const messages = [
    { role: 'user', text: 'Hi' },
    { role: 'assistant', text: 'Hello' },
  ];
  assert.deepEqual(live.rows, messages);
  assert.deepEqual(reduce(live, { type: 'hello', history: { messages } }), live);
});

test('atomic reconnect replaces the old stream and preserves pending decisions', () => {
  const hello = {
    type: 'hello',
    history: {
      messages: [
        { role: 'user', text: 'Plan today' },
        { role: 'tool', content: 'private data' },
      ],
    },
    running: true,
    replay: [{ type: 'text', text: 'Good' }],
    approvals: [{ id: 'p', command: 'Save?', kind: 'action' }],
  };
  const live = reduce(empty, hello);
  assert.deepEqual(reduce(live, hello), live);
  assert.equal(live.rows.length, 1);
  assert.equal(live.partial, 'Good');
  const prompted = reduce(live, { type: 'confirm', id: 'q', command: 'Save 2?' });
  const answered = reduce(prompted, { type: 'answered', id: 'p' });
  assert.deepEqual(
    answered.approvals.map((a) => a.id),
    ['q'],
  );
  const done = [
    { type: 'text', text: ' morning' },
    { type: 'final', text: 'Good morning' },
    { type: 'turn_end' },
  ].reduce(reduce, answered);
  assert.equal(done.rows.length, 2);
  assert.equal(done.rows[1].text, 'Good morning');
  assert.equal(done.partial, '');
  assert.equal(done.running, false);
  assert.deepEqual(done.approvals, []);
});
test('Stop removes unfinished output and keeps the user turn', () => {
  const stopped = [
    { type: 'sent', text: 'Question' },
    { type: 'text', text: 'Draft' },
    { type: 'cancelled' },
    { type: 'turn_end' },
  ].reduce(reduce, empty);
  assert.equal(stopped.partial, '');
  assert.deepEqual(
    stopped.rows.map((m) => m.text),
    ['Question', 'Stopped'],
  );
});
test('agenda uses profile wall times, preserves coverage and separates reminders', () => {
  const rows = timeline({
    calendar: {
      events: [
        {
          title: 'Later',
          timing: 'upcoming',
          start: '2026-05-01T15:00:00+08:00',
          end: '2026-05-01T16:00:00+08:00',
        },
        { title: 'Holiday', timing: 'all_day', start: '2026-05-01', end: '2026-05-02' },
      ],
    },
    reminders: {
      items: [{ at: '2026-05-01T14:00:00+08:00', label: 'Call', state: 'pending' }],
    },
  });
  assert.deepEqual(
    rows.map((r) => r.time),
    ['All day', '14:00', '15:00'],
  );
  assert.equal(rows[1].detail, 'Pending');
  assert.equal(rows[2].next, true);
  assert.deepEqual(timeline({ incomplete: ['calendar'] }), []);
});

test('reminder drafts target future events and skip a warning time that has passed', () => {
  const event = {
    title: 'Meet',
    start: '2026-05-01T15:00:00+08:00',
    end: '2026-05-01T16:00:00+08:00',
  };
  const [current, later] = timeline({
    calendar: {
      events: [
        { ...event, timing: 'in_progress' },
        { ...event, timing: 'upcoming' },
      ],
    },
  });
  assert.equal(current.next, false);
  assert.match(eventReminder(later, Date.parse('2026-05-01T06:30:00Z')), /10 minutes before/);
  assert.doesNotMatch(
    eventReminder(later, Date.parse('2026-05-01T06:55:00Z')),
    /10 minutes before/,
  );
});
