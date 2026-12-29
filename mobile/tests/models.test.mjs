import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChatCache } from '../src/chat-cache.ts';
import { destination, modelRequest, readPicker } from '../src/models.ts';
import { empty, reduce } from '../src/protocol.ts';

const quick = {
  names: ['quick', 'review'],
  name: 'quick',
  model: 'fast-chat',
  backend: 'openai',
  efforts: [],
  effort: null,
};
const review = {
  ...quick,
  name: 'review',
  model: 'large-chat',
  backend: 'openai-siwc',
  efforts: ['low', 'medium', 'high', 'xhigh'],
  effort: 'medium',
};
const hello = {
  type: 'hello',
  can_select_model: true,
  picker: quick,
  session: 'first',
  history: { messages: [{ role: 'user', text: 'Already here' }], cursor: 'one' },
};

test('only an explicitly supported, valid picker can open native controls', () => {
  for (const flag of [undefined, false, 1, 'true'])
    assert.equal(reduce(empty, { ...hello, can_select_model: flag }).picker, undefined);
  for (const picker of [
    null,
    {},
    { ...quick, names: ['quick'] },
    { ...quick, names: ['quick', 'quick'] },
    { ...quick, name: 'absent' },
    { ...quick, model: null },
    { ...quick, backend: 2 },
    { ...quick, effort: 'high' },
    { ...review, effort: null },
    { ...review, effort: 'max' },
    { ...review, efforts: ['medium', 5] },
    { ...review, names: ['review', '../../other'] },
  ])
    assert.equal(reduce(empty, { ...hello, picker }).picker, undefined);
  const onlyEffort = { ...review, names: ['review'] };
  assert.deepEqual(reduce(empty, { ...hello, picker: onlyEffort }).picker, onlyEffort);
  assert.deepEqual(readPicker({ ...quick, base_url: 'private', key: 'ignore' }), quick);
});

test('Flash accepts max without inheriting the ChatGPT effort options', () => {
  const flash = {
    ...quick,
    model: 'deepseek-flash',
    efforts: ['low', 'high', 'max'],
    effort: 'high',
  };
  const { picker } = reduce(empty, { ...hello, picker: flash });
  assert.deepEqual(modelRequest(picker, { kind: 'effort', level: 'max' }), {
    type: 'select_model',
    name: 'quick',
    effort: 'max',
    confirm_history: false,
  });
  for (const level of ['medium', 'xhigh'])
    assert.equal(modelRequest(picker, { kind: 'effort', level }), undefined);
});

test('a model switch needs explicit consent and does not carry effort across models', () => {
  for (const confirmed of [undefined, false, 1, 'true'])
    assert.equal(modelRequest(review, { kind: 'model', name: 'quick', confirmed }), undefined);
  for (const name of ['review', 'absent'])
    assert.equal(modelRequest(review, { kind: 'model', name, confirmed: true }), undefined);
  assert.deepEqual(modelRequest(review, { kind: 'model', name: 'quick', confirmed: true }), {
    type: 'select_model',
    name: 'quick',
    effort: null,
    confirm_history: true,
  });
  for (const level of ['max', 'medium', '', null])
    assert.equal(modelRequest(review, { kind: 'effort', level }), undefined);
  assert.equal(modelRequest(quick, { kind: 'effort', level: 'low' }), undefined);
  assert.deepEqual(modelRequest(review, { kind: 'effort', level: 'high' }), {
    type: 'select_model',
    name: 'review',
    effort: 'high',
    confirm_history: false,
  });
});

test('only an acknowledged change replaces the model, leaving messages and receipts alone', () => {
  const chat = reduce(empty, hello);
  const request = reduce(chat, { type: 'model_pending' });
  assert.equal(request.switching, true);
  assert.deepEqual(request.picker, quick);
  const switched = reduce(request, { type: 'model_state', picker: review, error: null });
  assert.equal(switched.switching, false);
  assert.deepEqual(switched.picker, review);
  assert.strictEqual(switched.rows, chat.rows);
  assert.equal(switched.running, false);
  assert.equal(switched.modelError, undefined);
  const high = { ...review, effort: 'high' };
  const adjusted = reduce(reduce(switched, { type: 'model_pending' }), {
    type: 'model_state',
    picker: high,
  });
  assert.deepEqual(adjusted.picker, high);
  assert.strictEqual(adjusted.rows, chat.rows);
  const back = reduce(reduce(adjusted, { type: 'model_pending' }), {
    type: 'model_state',
    picker: quick,
  });
  assert.deepEqual(back.picker.efforts, []);
  assert.equal(back.picker.effort, null);
  assert.strictEqual(reduce(back, { type: 'model_state', picker: review }), back);
});

test('a rejected change or monitor race cannot replace a turn, approval or pending delivery', () => {
  const chat = reduce(empty, hello);
  const pending = reduce(chat, { type: 'model_pending' });
  const active = reduce(pending, { type: 'monitor', history: hello.history });
  assert.equal(active.running, true);
  assert.equal(active.switching, true);
  assert.deepEqual(active.picker, quick);
  const approval = reduce(active, { type: 'confirm', id: 'confirm', command: 'Save' });
  const rejected = reduce(approval, {
    type: 'model_state',
    error: 'Wait for the current turn to finish.',
    picker: quick,
  });
  assert.equal(rejected.switching, false);
  assert.equal(rejected.running, true);
  assert.strictEqual(rejected.approvals, approval.approvals);
  assert.strictEqual(rejected.rows, approval.rows);
  assert.match(rejected.modelError, /finish/);
  assert.equal(reduce(rejected, { type: 'dismiss_model_error' }).modelError, undefined);
  const missing = reduce(pending, { type: 'model_state', picker: null });
  assert.equal(missing.switching, false);
  assert.equal(missing.picker, undefined);
  assert.ok(missing.modelError);
});

test('disconnect clears pending consent and cursor resume takes the host selection afresh', () => {
  const cache = new ChatCache();
  const initial = reduce(empty, cache.resume(hello).frame);
  cache.track('first', 'file-1', { role: 'user', text: 'Draft' }, initial.rows);
  const offline = reduce(reduce(initial, { type: 'model_pending' }), {
    type: 'model_disconnected',
  });
  assert.equal(offline.switching, false);
  assert.equal(offline.picker, undefined);
  assert.strictEqual(reduce(offline, { type: 'model_state', picker: review }), offline);
  const { frame } = cache.resume({
    ...hello,
    history: { offset: 1, cursor: 'one', messages: [] },
    picker: review,
  });
  const synced = reduce(offline, frame);
  assert.deepEqual(synced.picker, review);
  assert.equal(synced.switching, false);
  assert.equal(synced.rows[0].text, 'Already here');
  assert.equal(synced.rows[1].delivery.state, 'unconfirmed');
  assert.equal(cache.outstanding('first').delivery.id, 'file-1');
  assert.equal(cache.get('first').picker, undefined);
  const other = reduce(synced, { ...hello, session: 'second', picker: quick });
  assert.deepEqual(other.picker, quick);
  assert.equal(other.rows.length, 1);
});

test('setup only accepts display-safe choices, and a new hello leaves setup', () => {
  const choices = [
    {
      name: 'quick',
      backend: 'openai',
      model: 'fast-chat',
      status: 'missing_key',
      token: 'discard',
    },
    { name: 'review', backend: 'openai-siwc', status: 'ready' },
  ];
  const setup = reduce(empty, { type: 'model_setup', choices, has_history: true });
  assert.equal(setup.setup.history, true);
  assert.equal(setup.setup.requiresConsent, false);
  const consent = reduce(empty, {
    type: 'model_setup',
    choices,
    has_history: true,
    requires_consent: true,
    destination_reason: 'changed',
    history: { messages: [{ text: 'saved message' }] },
  });
  assert.equal(consent.setup.requiresConsent, true);
  assert.equal(consent.setup.reason, 'changed');
  assert.ok(!JSON.stringify(consent).includes('saved message'));
  assert.equal(reduce(consent, hello).setup, undefined);
  assert.equal(setup.setup.choices[0].status, 'missing_key');
  assert.equal(destination(setup.setup.choices[0]), 'quick · fast-chat · openai');
  const path = reduce(empty, {
    type: 'model_setup',
    choices: [{ ...choices[0], model: '/private/path' }],
  });
  assert.equal(path.setup.choices[0].model, undefined);
  assert.ok(!JSON.stringify(setup).includes('discard'));
  assert.equal(reduce(setup, hello).setup, undefined);
  assert.deepEqual(reduce(empty, { type: 'model_setup', choices: [null] }).setup.choices, []);
  const valid = readPicker({ ...review, choices });
  assert.equal(modelRequest(valid, { kind: 'model', name: 'quick', confirmed: true }), undefined);
  assert.equal(readPicker({ ...review, choices: choices.slice(1) }), undefined);
  assert.equal(readPicker({ ...review, choices: [choices[0], choices[0]] }), undefined);
  assert.equal(
    readPicker({ ...review, choices: [{ ...choices[0], status: 'toString' }, choices[1]] }),
    undefined,
  );
});
test('provider labels only use known names and never copy endpoint text', () => {
  for (const [provider, label] of [['DeepSeek', 'DeepSeek'], ['https://private.example', 'openai']]) {
    const state = reduce(empty, { type: 'model_setup', requires_consent: true, destination_reason: 'unknown',
      choices: [{ name: 'chat', backend: 'openai', status: 'ready', provider }] });
    assert.equal(state.setup.reason, 'unknown');
    assert.equal(destination(state.setup.choices[0]), 'chat · ' + label);
    assert.ok(!JSON.stringify(state).includes('private.example'));
  }
});
