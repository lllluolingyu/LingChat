import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshness, panelRead, ReadSlot } from '../src/reads.ts';
import {
  agendaMutation,
  currentDay,
  matchesProfile,
  updateHistory,
  usableView,
} from '../src/content.ts';
import { timeline } from '../src/protocol.ts';
import { Timings } from '../src/timings.ts';
import { tabPosition } from '../src/chrome/scenes.ts';

test('browsing before verification shares bootstrap, warm visits skip reads, resume checks identity', () => {
  for (const page of ['chat', 'today', 'inbox', 'device']) {
    assert.equal(panelRead(page, false, true, false, false), 'today');
    assert.equal(panelRead(page, true, true, false, false), undefined);
  }
  assert.equal(panelRead('chat', true, false, true, true), undefined);
  assert.equal(panelRead('today', true, true, true, false), 'device');
  assert.equal(panelRead('today', true, true, true, true), 'inbox');
  assert.equal(panelRead('today', true, false, true, true), 'today');
  assert.equal(panelRead('device', true, false, false, false), 'device');
  assert.equal(panelRead('inbox', true, false, false, false), 'inbox');
});

test('sleep cancels in-flight refresh without resetting the age of a good response', async () => {
  assert.deepEqual(freshness, {
    today: 600000,
    history: 300000,
    inbox: 30000,
    device: 86400000,
  });
  for (const ttl of Object.values(freshness)) {
    const slot = new ReadSlot(ttl);
    const before = Date.now();
    slot.save('good');
    const after = Date.now();
    const read = slot.read(async () => 'late', true);
    assert.ok(slot.loading);
    slot.cancel();
    assert.equal(await read, undefined);
    assert.equal(slot.loading, false);
    assert.equal(await slot.read(async () => 'unexpected'), 'good');
    assert.ok(slot.remaining(before + ttl - 1) > 0);
    assert.equal(slot.remaining(after + ttl), 0);
    assert.equal(slot.remaining(before - 1), 0);
    assert.equal(slot.value, 'good');
  }
});

test('a same-day saved agenda lasts beyond four hours but never crosses Home midnight', () => {
  const day = { date: '2026-03-08', timezone: 'America/New_York' };
  assert.ok(currentDay(day, Date.parse('2026-03-08T05:00Z')));
  assert.ok(currentDay(day, Date.parse('2026-03-09T03:59:59Z')));
  assert.equal(currentDay(day, Date.parse('2026-03-09T04:00Z')), false);
  for (const timezone of ['Asia/Shanghai', 'UTC+08:00']) {
    assert.ok(currentDay({ ...day, timezone }, Date.parse('2026-03-08T15:59Z')));
    assert.equal(currentDay({ ...day, timezone }, Date.parse('2026-03-08T16:00Z')), false);
  }
  assert.equal(currentDay({ ...day, timezone: 'Invalid/Zone' }), false);
});

test('device view is owner and expiry bound, and matching the pairing alone is insufficient', () => {
  const saved = Date.parse('2026-03-08T05:00Z');
  const me = {
    id: 'device',
    profile: 'daily',
    profile_id: 'store',
    today: true,
    inbox: true,
    expires: saved / 1000 + 100000,
  };
  const view = { owner: 'one', saved, me };
  assert.ok(usableView(view, 'one', saved + 5 * 3600000));
  assert.equal(usableView(view, 'two', saved), false);
  assert.equal(usableView(view, 'one', saved - 1), false);
  assert.equal(usableView(view, 'one', saved + freshness.device), false);
  assert.equal(
    usableView({ ...view, me: { ...me, expires: saved / 1000 } }, 'one', saved),
    false,
  );
  assert.equal(usableView({ owner: 'one', saved }, 'one', saved), false);
  assert.ok(matchesProfile(me, { ...me, expires: me.expires + 300 }));
  for (const different of [
    { profile_id: 'other' },
    { id: 'other' },
    { today: false },
    { inbox: false },
    { profile: 'coding' },
  ])
    assert.equal(matchesProfile(me, { ...me, ...different }), false);
});

test('local clock advances upcoming and elapsed flags without guessing all-day or unknown times', () => {
  const event = {
    title: 'go',
    start: '2026-03-08T11:00:00+08:00',
    end: '2026-03-08T12:00:00+08:00',
  };
  const data = {
    calendar: {
      events: ['upcoming', 'in_progress', 'unknown', 'all_day'].map((timing) => ({
        ...event,
        timing,
      })),
    },
  };
  const rows = (t) => timeline(data, Date.parse('2026-03-08T' + t + 'Z'));
  assert.equal(rows('02:59').filter((r) => r.next).length, 1);
  assert.equal(
    rows('03:00').some((r) => r.next || r.elapsed),
    false,
  );
  assert.equal(rows('04:00').filter((r) => r.elapsed).length, 2);
});

test('only agenda mutations including replayed changes invalidate Today', () => {
  for (const name of [
    'agenda_read',
    'calendar_list',
    'task_list',
    'reminder_list',
    'search_web',
  ])
    assert.equal(agendaMutation({ type: 'tool_call', name }), false);
  assert.equal(agendaMutation({ type: 'turn_end' }), false);
  for (const name of [
    'calendar_add',
    'calendar_update',
    'calendar_remove',
    'task_update',
    'schedule',
  ]) {
    const call = { type: 'tool_call', name };
    assert.ok(agendaMutation(call));
    assert.ok(agendaMutation({ type: 'hello', replay: [call] }));
    assert.ok(agendaMutation({ type: 'tool_result', name, ok: true }));
    assert.equal(agendaMutation({ type: 'tool_result', name, ok: false }), false);
  }
});

test('history updates titles in place and promotes only new or active chats without duplicates', () => {
  const list = {
    enabled: true,
    sessions: [
      { id: 'a', title: 'A' },
      { id: 'b', title: 'B' },
    ],
  };
  assert.equal(updateHistory(list, 'b', 'B'), list);
  const renamed = updateHistory(list, 'b', 'New');
  assert.deepEqual(
    renamed.sessions.map((s) => s.title),
    ['A', 'New'],
  );
  assert.deepEqual(
    updateHistory(renamed, 'b').sessions.map((s) => s.title),
    ['New', 'A'],
  );
  assert.deepEqual(
    updateHistory(list, 'c', 'Copy').sessions.map((s) => s.title),
    ['Copy', 'A', 'B'],
  );
  assert.deepEqual(
    list.sessions.map((s) => s.title),
    ['A', 'B'],
  );
  const disabled = { enabled: false, sessions: [] };
  assert.equal(updateHistory(disabled, 'a', 'A'), disabled);
});

test('drawer, preload and explicit pull share a read, then only pull bypasses freshness', async () => {
  const slot = new ReadSlot(30_000);
  let count = 0;
  const load = async () => ++count;
  const initial = slot.read(load);
  assert.equal(slot.read(load), initial);
  assert.equal(slot.read(load, true), initial);
  assert.equal(await initial, 1);
  assert.equal(await slot.read(load), 1);
  assert.equal(await slot.read(load, true), 2);
  slot.expire();
  assert.equal(slot.value, 2);
  await assert.rejects(
    slot.read(async () => {
      throw Error('Offline');
    }),
  );
  assert.equal(slot.value, 2);
  assert.equal(await slot.read(load), 3);
});

test('a superseded read cannot override a mark-read response or return after backgrounding', async () => {
  const slot = new ReadSlot(15000);
  const delayed = Promise.withResolvers();
  const first = slot.read(() => delayed.promise);
  slot.save({ unread: 0 });
  delayed.resolve({ unread: 1 });
  assert.equal(await first, undefined);
  assert.equal(slot.value.unread, 0);
  const closing = slot.read(async () => {
    throw Error('Device closed');
  }, true);
  slot.invalidate();
  assert.equal(await closing, undefined);
  assert.equal(slot.fresh(), false);
  assert.equal(slot.value.unread, 0);
  assert.equal((await slot.read(async () => ({ unread: 2 }))).unread, 2);
});

test('tab scrub maps screen points continuously, respects RTL and clamps at the ends', () => {
  assert.equal(tabPosition(-12, 300, 3, false), 0);
  assert.equal(tabPosition(100, 300, 3, false), 0.5);
  assert.equal(tabPosition(150, 300, 3, false), 1);
  assert.equal(tabPosition(322, 300, 3, false), 2);
  assert.equal(tabPosition(100, 300, 3, true), 1.5);
  assert.equal(tabPosition(0, 200, 2, true), 1);
});

test('timings publish bounded stable snapshots with no message or device data', () => {
  const t = new Timings();
  const prev = t.recent();
  let changes = 0;
  const stop = t.subscribe(() => changes++);
  for (let i = 0; i < 18; i++) t.record('Chat', performance.now());
  stop();
  t.record('History', performance.now());
  assert.equal(changes, 18);
  assert.equal(prev.length, 0);
  assert.equal(t.recent(), t.recent());
  assert.equal(t.recent().length, 16);
  assert.deepEqual(Object.keys(t.recent()[0]), ['action', 'ms']);
});
