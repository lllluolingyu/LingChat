import assert from 'node:assert/strict';
import test from 'node:test';
import { healthRows, healthNote, homeWarning } from '../src/health.ts';

const normal = {
  status: 'healthy', server: 'running', scheduler: 'healthy', relay: 'disabled',
  last_scan: '2026-11-17T07:04:03+00:00', model: 'ready', database: 'readable',
  sessions: 'readable', active_turns: 1,
  pending_notifications: 3, pending_after_failure: 0, paused_deliveries: 0,
};

test('Today warns about stale scans even if the owner lock is held', () => {
  assert.equal(homeWarning(), '');
  assert.equal(homeWarning({ service: 'running' }), '');
  assert.match(homeWarning({ service: 'offline' }), /scheduler/);
  assert.match(homeWarning({ service: 'running', scan_recent: false }), /delayed/);
  assert.match(homeWarning({ paused_deliveries: 2, pending_after_failure: 3 }), /paused/);
  assert.match(homeWarning({ pending_after_failure: 1 }), /another delivery/);
});

test('health separates failures, disabled transport and undelivered work', () => {
  assert.equal(healthNote(normal), '');
  assert.match(healthNote({ ...normal, model: 'sign_in' }), /model/);
  assert.match(healthNote({ ...normal, relay: 'offline' }), /relay/);
  assert.match(healthNote({ ...normal, scheduler: 'stale' }), /scheduler/);
  assert.match(healthNote({ ...normal, paused_deliveries: 1 }), /paused/);
  assert.match(healthNote({ ...normal, status: 'degraded', sessions: 'unavailable' }), /database/);
});

test('a failed check cannot be misread as an empty queue', () => {
  const values = Object.fromEntries(healthRows({
    ...normal, last_scan: null, pending_notifications: null, model: 'sign_in',
    secret: 'ignore', profile_id: 'private',
  }));
  assert.equal(values.Pending, 'Unknown');
  assert.equal(values.Paused, '0');
  assert.equal(values['Last scan'], 'Unknown');
  assert.equal(values['Model setup'], 'Sign in');
  assert.doesNotMatch(JSON.stringify(values), /private|ignore/);
});
