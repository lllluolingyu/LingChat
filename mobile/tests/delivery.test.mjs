import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatCache } from '../src/chat-cache.ts';
import { empty, reduce } from '../src/protocol.ts';

function receipt(id, state) {
  return { type: 'delivery', client_id: id, state };
}

test('Sent confirms a specific input while /compact is still running', () => {
  const pending = reduce(empty, { type: 'sent', text: '/compact', client_id: 'first' });
  assert.equal(pending.rows[0].delivery.state, 'sending');
  assert.equal(reduce(pending, receipt('other', 'sent')), pending);
  const accepted = reduce(pending, receipt('first', 'sent'));
  assert.equal(accepted.rows[0].delivery.state, 'sent');
  assert.equal(accepted.running, true);
  assert.equal(reduce(accepted, receipt('first', 'failed')), accepted);
  const failed = [{ type: 'error', message: 'Compaction failed' }, { type: 'turn_end' }].reduce(
    reduce,
    accepted,
  );
  assert.equal(failed.running, false);
  assert.equal(failed.rows[0].delivery.state, 'sent');
  const resumed = reduce(empty, {
    type: 'hello',
    running: true,
    active_command: '/compact',
    last_client_id: 'first',
    history: { messages: [] },
  });
  assert.equal(resumed.rows.length, 1);
  assert.equal(resumed.rows[0].text, '/compact');
});

test('a failed message remains distinguishable from the next identical message', () => {
  const chat = [
    { type: 'sent', client_id: 'a', text: 'Hello' },
    receipt('a', 'failed'),
    { type: 'turn_end' },
    { type: 'sent', client_id: 'b', text: 'Hello' },
    receipt('a', 'sent'),
    receipt('b', 'unconfirmed'),
  ].reduce(reduce, empty);
  assert.deepEqual(
    chat.rows.map((r) => r.delivery.state),
    ['failed', 'unconfirmed'],
  );
  const settled = reduce(chat, receipt('b', 'sent'));
  assert.equal(settled.rows[1].delivery.state, 'sent');
  assert.equal(settled.rows[0], chat.rows[0]);
});

test('an interrupted file upload can be reconciled without retaining bytes or clearing changed drafts', () => {
  const cache = new ChatCache();
  const files = [
    { name: 'notes.txt', kind: 'file', size: 2, data: 'hi', uri: 'file:///local' },
  ];
  const history = {
    messages: [{ role: 'user', text: 'monitor', synthetic: true }],
    cursor: 'c',
  };
  const hello = cache.merge({ type: 'hello', session: 's', history });
  const request = { role: 'user', text: '', attachments: files };
  cache.track('s', 'upload', request, history.messages);
  const pending = cache.outstanding('s');
  assert.doesNotMatch(JSON.stringify(pending), /uri|data|local/);
  assert.equal(cache.matchesSelection(files, 'upload'), true);
  assert.equal(cache.matchesSelection([...files], 'upload'), false);
  const chat = reduce(empty, { ...hello, unconfirmed: pending });
  assert.equal(chat.rows[0].synthetic, true);
  assert.equal(chat.rows[1].delivery.state, 'unconfirmed');
  cache.display('s', chat.rows);
  assert.deepEqual(cache.get('s').visible, history.messages);
  assert.equal(cache.settle('s', 'unrelated'), undefined);
  assert.equal(cache.settle('other-chat', 'upload'), undefined);
  assert.equal(cache.outstanding('s'), pending);
  const { frame: resumed, accepted } = cache.resume({
    type: 'hello',
    session: 's',
    last_client_id: 'upload',
    history: { messages: [request], offset: 1 },
  });
  assert.equal(accepted, pending);
  assert.equal(cache.outstanding('s'), undefined);
  const rows = reduce(chat, resumed).rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[1].attachments[0].name, 'notes.txt');
  assert.doesNotMatch(JSON.stringify(rows), /uri|data|local/);
});

test('status receipts stay outside the transcript and clear when the card opens', () => {
  const pending = reduce(empty, { type: 'sent', command: '/status', client_id: 's' });
  assert.equal(pending.statusDelivery.state, 'sending');
  const accepted = reduce(pending, receipt('s', 'sent'));
  assert.equal(accepted.statusDelivery.state, 'sent');
  const done = [
    { type: 'final', command: '/status', text: 'Ready' },
    { type: 'turn_end' },
  ].reduce(reduce, accepted);
  assert.equal(done.rows.length, 0);
  assert.equal(done.statusDelivery, undefined);
  assert.equal(done.status.text, 'Ready');
});

test('a lost /status receipt stays out of the chat after the phone backgrounds', () => {
  const cache = new ChatCache();
  cache.track('s', 'status-id', { role: 'user', text: '/status' }, []);
  const resumed = reduce(empty, {
    type: 'hello',
    commands: [{ name: '/status', kind: 'session' }],
    history: { messages: [] },
    unconfirmed: cache.outstanding('s'),
  });
  assert.equal(resumed.statusDelivery.state, 'unconfirmed');
  assert.equal(resumed.rows.length, 0);
  const next = reduce(resumed, { type: 'sent', text: 'hello', client_id: 'next' });
  assert.equal(next.statusDelivery, undefined);
  assert.equal(next.rows.length, 1);
});

test('a lost receipt never adds a second bubble below the saved answer', () => {
  const question = { role: 'user', text: '用的是expo glass effect' };
  const answer = { role: 'assistant', text: 'GlassContainer…', seq: 19 };
  const prior = [question, { role: 'assistant', text: 'Earlier answer' }];
  for (const incremental of [true, false]) {
    const cache = new ChatCache();
    cache.merge({ type: 'hello', session: 's', history: { messages: prior } });
    cache.track('s', 'lost', question, prior);
    const history = incremental
      ? { offset: prior.length, messages: [question, answer] }
      : { messages: [...prior, question, answer] };
    const { frame } = cache.resume({ type: 'hello', session: 's', history });
    const chat = reduce(empty, frame);
    assert.deepEqual(chat.rows, [...prior, question, answer]);
    assert.equal(cache.outstanding('s'), undefined);
    const next = cache.resume({
      type: 'hello',
      session: 's',
      history: { offset: 4, messages: [] },
    });
    assert.deepEqual(reduce(chat, next.frame).rows, chat.rows);
  }
});

test('an unsaved attempt cannot hide the saved occurrence of a retry', () => {
  const cache = new ChatCache();
  const question = { role: 'user', text: 'again' };
  const resume = (messages) =>
    cache.resume({ type: 'hello', session: 's', history: { messages } }).frame;
  cache.track('s', 'first', question, []);
  const chat = reduce(empty, resume([]));
  assert.equal(chat.rows[0].delivery.state, 'unconfirmed');
  cache.track('s', 'retry', question, chat.rows);
  assert.deepEqual(reduce(chat, resume([question])).rows, [question]);
  assert.equal(cache.outstanding('s'), undefined);
});

test('old identical text, monitor events and quotes cannot confirm a new send', () => {
  const cache = new ChatCache();
  const question = { role: 'user', text: 'again' };
  const prior = [question, { role: 'assistant', text: 'prior' }];
  cache.track('s', 'new', question, prior);
  const messages = [
    ...prior,
    { ...question, synthetic: true },
    { role: 'assistant', text: 'again' },
  ];
  const { frame } = cache.resume({
    type: 'hello',
    session: 's',
    last_client_id: 'old',
    history: { messages },
  });
  const chat = reduce(empty, frame);
  assert.equal(chat.rows.at(-1).delivery.state, 'unconfirmed');
  assert.equal(cache.outstanding('s').delivery.id, 'new');
  assert.equal(reduce(chat, { type: 'turn_end', last_client_id: 'other' }).rows, chat.rows);
  assert.equal(
    reduce(chat, { type: 'turn_end', last_client_id: 'new' }).rows.at(-1).delivery.state,
    'sent',
  );
});

test('a newer turn does not hide the exact receipt for an older submission', () => {
  const cache = new ChatCache();
  cache.track('s', 'earlier', { role: 'user', text: '/compact' }, []);
  const { accepted, frame } = cache.resume({
    type: 'hello',
    session: 's',
    last_client_id: 'later',
    recent_client_ids: ['earlier', 'later'],
    history: { messages: [] },
  });
  assert.equal(accepted.delivery.id, 'earlier');
  assert.equal(cache.outstanding('s'), undefined);
  assert.deepEqual(reduce(empty, frame).rows, []);
});

test('file labels can suppress a duplicate but cannot authorize clearing a draft', () => {
  const cache = new ChatCache();
  const file = { name: 'a.txt', size: 5, kind: 'file' };
  const message = { role: 'user', text: '', attachments: [file] };
  cache.track('s', 'unknown', message, []);
  const resume = (attachment) =>
    cache.resume({
      type: 'hello',
      session: 's',
      history: { messages: [{ ...message, attachments: [attachment] }] },
    });
  assert.ok(resume({ ...file, name: 'b.txt' }).frame.unconfirmed);
  assert.ok(resume({ ...file, size: 6 }).frame.unconfirmed);
  const { frame, accepted } = resume({ ...file, kind: 'text' });
  assert.equal(accepted, undefined);
  assert.equal(reduce(empty, frame).rows.length, 1);
  assert.equal(cache.outstanding('s'), undefined);
});
