import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statusDetails } from '../src/status.ts';

const snapshot = {
  tokens: 12000,
  max_tokens: 128000,
  messages: 10,
  max_messages: 200,
  tools: 10,
  compact_tokens: 108800,
  compact_messages: 170,
  input_tokens: 10000,
  cached_tokens: 0,
  session_input_tokens: 100000,
  session_cached_tokens: 86000,
  context_measured: false,
  compaction_count: 2,
  last_compact_seconds_ago: 1080,
  last_compact_before_tokens: 109000,
  last_compact_after_tokens: 14000,
};

test('cache, context source and latest compaction are independent', () => {
  const data = statusDetails(snapshot);
  assert.equal(data.threshold, 85);
  assert.equal(data.source, 'Local estimate');
  assert.deepEqual(
    data.rates.map((r) => r.value),
    ['0.0%', '86.0%'],
  );
  assert.equal(data.last, 'Last compact 18 min ago');
  assert.match(data.reduction, /→/);
  assert.match(data.headroom, /160 messages/);
  for (const values of [{ tokens: 108800 }, { messages: 200 }]) {
    assert.equal(
      statusDetails({ ...snapshot, ...values }).headroom,
      'Auto-compact threshold reached',
    );
  }
});

test('older servers and unmeasured requests do not invent history or zero rates', () => {
  const older = statusDetails({
    tokens: 5,
    max_tokens: 10,
    messages: 2,
    max_messages: 10,
    tools: 1,
    input_tokens: null,
    cached_tokens: null,
  });
  assert.equal(older.threshold, null);
  assert.equal(older.headroom, 'Auto-compact off');
  assert.equal(older.last, '');
  assert.equal(older.reduction, '');
  assert.deepEqual(older.rates, []);
});
