import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppActivity, backgroundGrace } from '../src/activity.ts';

test('Notification Center and other inactive overlays leave the viewer untouched', () => {
  const activity = new AppActivity('active');
  const initial = activity.snapshot();
  const unsubscribe = activity.subscribe(() => assert.fail('unexpected change'));
  for (const state of ['inactive', 'active', 'inactive', 'inactive', 'active']) {
    assert.equal(activity.change(state), undefined);
    assert.equal(activity.snapshot(), initial);
  }
  unsubscribe();
  activity.dispose();
});

test('a brief switch pauses polling without releasing the viewer or extending the deadline', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const activity = new AppActivity('active');
  const states = [];
  activity.subscribe(() => states.push(activity.snapshot()));
  activity.change('background', 100);
  activity.change('inactive', 200);
  activity.change('background', 300);
  assert.equal(activity.change('active', 500), 400);
  t.mock.timers.tick(backgroundGrace);
  assert.deepEqual(states, [
    { foreground: false, retained: true, generation: 0 },
    { foreground: true, retained: true, generation: 0 },
  ]);
  activity.change('background', 600);
  t.mock.timers.tick(backgroundGrace - 1);
  assert.ok(activity.snapshot().retained);
  t.mock.timers.tick(1);
  assert.deepEqual(activity.snapshot(), { foreground: false, retained: false, generation: 1 });
  assert.equal(activity.change('active', 600 + backgroundGrace), undefined);
  assert.deepEqual(activity.snapshot(), { foreground: true, retained: true, generation: 1 });
  activity.dispose();
});

test('the viewer survives the former cutoff and expires at exactly five minutes', () => {
  assert.equal(backgroundGrace, 300_000);
  const activity = new AppActivity('active');
  for (const elapsed of [30_000, 31_900, 120_000, 299_999, 300_000]) {
    const generation = activity.snapshot().generation;
    activity.change('background', 100);
    activity.change('background', 20_000);
    activity.change('active', 100 + elapsed);
    assert.equal(activity.snapshot().generation, generation + Number(elapsed === 300_000));
  }
  activity.dispose();
});

test('suspended JS timers, clock changes and a background launch must not reuse old viewers', () => {
  const activity = new AppActivity('background');
  assert.equal(activity.snapshot().retained, false);
  assert.equal(activity.change('active', 1), undefined);
  for (const elapsed of [backgroundGrace, backgroundGrace + 1, -1]) {
    const generation = activity.snapshot().generation;
    activity.change('background', 10);
    assert.equal(activity.change('active', 10 + elapsed), undefined);
    assert.equal(activity.snapshot().generation, generation + 1);
    assert.ok(activity.snapshot().foreground);
  }
  activity.dispose();
});

test('disposing a link cancels its pending release', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const activity = new AppActivity('active');
  activity.change('background');
  activity.dispose();
  t.mock.timers.tick(backgroundGrace);
  assert.equal(activity.snapshot().generation, 0);
});
