import assert from 'node:assert/strict';
import test from 'node:test';
import { observeReduction } from '../src/chrome/accessibility.ts';

function observe(kind = 'transparency') {
  const initial = Promise.withResolvers();
  const enabled = [];
  let listener;
  const stop = observeReduction(
    {
      isReduceTransparencyEnabled: () => {
        assert.equal(kind, 'transparency');
        return initial.promise;
      },
      isReduceMotionEnabled: () => {
        assert.equal(kind, 'motion');
        return initial.promise;
      },
      addEventListener(name, cb) {
        assert.equal(
          name,
          kind === 'motion' ? 'reduceMotionChanged' : 'reduceTransparencyChanged',
        );
        listener = cb;
        return {
          remove: () => {
            listener = undefined;
          },
        };
      },
    },
    kind,
    (value) => enabled.push(value),
  );
  return { initial, enabled, stop, change: (reduced) => listener?.(reduced) };
}

test('glass follows the initial transparency setting and subsequent changes', async () => {
  const { initial, enabled, change, stop } = observe();
  assert.deepEqual(enabled, []);
  initial.resolve(false);
  await initial.promise;
  change(true);
  change(false);
  assert.deepEqual(enabled, [true, false, true]);
  stop();
});

test('a stale initial read never overrides a newer accessibility preference', async () => {
  const { initial, enabled, change, stop } = observe();
  change(true);
  initial.resolve(false);
  await initial.promise;
  assert.deepEqual(enabled, [false]);
  stop();
});

test('a failed accessibility read stays opaque and still listens for changes', async () => {
  const { initial, enabled, change, stop } = observe();
  initial.reject(new Error('Unavailable'));
  await assert.rejects(initial.promise);
  assert.deepEqual(enabled, []);
  change(false);
  assert.deepEqual(enabled, [true]);
  stop();
});

test('unmount removes the listener and ignores a pending initial read', async () => {
  const { initial, enabled, change, stop } = observe();
  stop();
  change(false);
  initial.resolve(false);
  await initial.promise;
  assert.deepEqual(enabled, []);
});

test('Reduce Motion disables the spring even if transparency stays enabled', async () => {
  const { initial, enabled, change, stop } = observe('motion');
  initial.resolve(true);
  await initial.promise;
  change(false);
  change(true);
  stop();
  change(false);
  assert.deepEqual(enabled, [false, true, false]);
});
