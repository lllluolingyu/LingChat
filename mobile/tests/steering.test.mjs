import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatCache } from '../src/chat-cache.ts';
import { empty, reduce } from '../src/protocol.ts';
import { canSteer } from '../src/steering.ts';

const hello = {
  type: 'hello',
  session: 'one',
  can_steer: true,
  running: true,
  turn_id: 'user-1',
};
const instruction = { client_id: 'dir-1', text: 'new instruction' };

test('only a supported, acknowledged active message takes a text instruction', () => {
  const active = reduce(empty, hello);
  assert.ok(canSteer(active, 'go'));
  for (const change of [
    { can_steer: 1 },
    { can_steer: false },
    { running: false },
    { turn_id: undefined },
    { turn_id: [] },
    { active_command: '/compact' },
    { approvals: [{ id: 'approval' }] },
  ])
    assert.equal(canSteer(reduce(empty, { ...hello, ...change }), 'go'), false);
  for (const text of [' ', '/status', '/compact@agent now', 'x'.repeat(30001)])
    assert.equal(canSteer(active, text), false);
  const idle = reduce(empty, { ...hello, running: false });
  const send = { type: 'sent', client_id: 'submitted', text: 'ask' };
  const sent = reduce(idle, send);
  const delivery = { type: 'delivery', client_id: send.client_id, state: 'sent' };
  assert.equal(canSteer(sent, 'go'), false);
  assert.equal(canSteer(reduce(sent, { ...delivery, client_id: 'other' }), 'go'), false);
  const received = reduce(sent, delivery);
  assert.equal(received.turnId, send.client_id);
  assert.ok(canSteer(received, 'go'));
  for (const type of ['final', 'error', 'turn_end'])
    assert.equal(canSteer(reduce(received, { type }), 'go'), false);
  assert.equal(
    canSteer(reduce(reduce(idle, { ...send, text: '/compact' }), delivery), 'go'),
    false,
  );
});

test('handoff replaces the incomplete stream only when the instruction starts', () => {
  const chat = reduce(reduce(empty, hello), { type: 'text', text: 'partial' });
  assert.strictEqual(reduce(chat, { type: 'steer_queued', ...instruction }), chat);
  const stopped = reduce(chat, { type: 'cancelled', steered: true });
  assert.equal(stopped.rows.length, 0);
  const messages = [
    { role: 'user', text: 'first' },
    { role: 'user', text: instruction.text },
  ];
  const next = reduce(stopped, {
    type: 'steer_started',
    client_id: instruction.client_id,
    history: { messages },
  });
  assert.equal(next.partial, '');
  assert.deepEqual(next.rows, messages);
  assert.ok(canSteer(next, 'more'));
  assert.equal(next.turnId, instruction.client_id);
});

test('the phone keeps exactly one instruction per session and resolves receipts by ID', () => {
  const cache = new ChatCache();
  const queue = cache.steering;
  queue.submit('one', instruction);
  const receive = (frame, text = instruction.text) => queue.receive('one', frame, text);
  assert.equal(queue.get('two'), undefined);
  assert.equal(receive({ type: 'steer_received', client_id: 'other' }), undefined);
  assert.equal(receive({ type: 'steer_queued', ...instruction }).pending.queued, true);
  const waiting = receive({ ...hello, queued_steer: instruction });
  assert.equal(waiting.pending.queued, true);
  assert.equal(waiting.draft, undefined);
  assert.equal(receive({ ...hello, recent_client_ids: ['dir-1', 'later'] }).draft, '');
  assert.equal(queue.get('one'), undefined);
  queue.submit('one', instruction);
  assert.equal(receive({ type: 'steer_started', ...instruction }, 'another').draft, undefined);
  assert.equal(queue.get('one'), undefined);
  queue.submit('one', instruction);
  assert.equal(receive({ type: 'steer_started', ...instruction }).draft, '');
});

test('Stop, missing acknowledgements and stale replies keep the draft editable', () => {
  const queue = new ChatCache().steering;
  for (const frame of [
    { type: 'steer_rejected', ...instruction },
    { type: 'steer_returned', ...instruction },
    { type: 'turn_end' },
    hello,
  ]) {
    queue.submit('one', instruction);
    const result = queue.receive('one', frame, instruction.text);
    assert.ok(result.notice);
    assert.equal(result.draft, undefined);
    assert.equal(queue.get('one'), undefined);
  }
  // Join a turn steered on desktop without clobbering a local draft.
  queue.receive('one', { ...hello, queued_steer: instruction }, 'next');
  const returned = queue.receive('one', { ...instruction, type: 'steer_returned' }, 'next');
  assert.equal(returned.draft, instruction.text + '\nnext');
});
