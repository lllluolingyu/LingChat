import { sessionKey, type Frame, type Me, type Session } from './protocol.ts';
import { freshness } from './reads.ts';

export type History = { enabled: boolean; sessions: Session[]; profile_id?: string };
export type SavedView = {
  owner: string;
  saved: number;
  me: Me;
  agenda?: {
    date: string;
    timezone: string;
    time: string;
    entries: { time: string; title: string; until?: number }[];
  };
};

// Compare calendar days in Home's timezone, including on DST transitions.
export function currentDay(agenda: { date: string; timezone: string }, now = Date.now()) {
  const fixed = /^UTC([+-])(\d\d):(\d\d)(?::(\d\d))?$/.exec(agenda.timezone);
  if (fixed) {
    const seconds = +fixed[2] * 3600 + +fixed[3] * 60 + Number(fixed[4] ?? 0);
    const offset = fixed[1] === '+' ? seconds : -seconds;
    return new Date(now + offset * 1000).toISOString().slice(0, 10) === agenda.date;
  }
  try {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone: agenda.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now);
    return (
      ['year', 'month', 'day'].map((k) => parts.find((p) => p.type === k)?.value).join('-') ===
      agenda.date
    );
  } catch {
    return false;
  }
}

export function usableView(view: SavedView, owner: string, now = Date.now()) {
  return (
    view.owner === owner &&
    view.me?.expires * 1000 > now &&
    typeof view.me.id === 'string' &&
    typeof view.me.profile === 'string' &&
    typeof view.me.today === 'boolean' &&
    typeof view.me.inbox === 'boolean' &&
    view.saved <= now &&
    now - view.saved < freshness.device
  );
}

export function matchesProfile(a: Me, b: Me) {
  return (
    sessionKey(a) === sessionKey(b) &&
    a.profile === b.profile &&
    a.today === b.today &&
    a.inbox === b.inbox
  );
}

export function agendaMutation(frame: Frame): boolean {
  if (frame.type === 'hello') return !!frame.replay?.some(agendaMutation);
  // A viewer may detach before the result arrives. Invalidate on dispatch
  // as well as success, including calls replayed on reconnect.
  return (
    (frame.type === 'tool_call' || (frame.type === 'tool_result' && frame.ok !== false)) &&
    ['calendar_add', 'calendar_update', 'calendar_remove', 'task_update', 'schedule'].includes(
      frame.name ?? '',
    )
  );
}

// A hello updates the server title in place. Only accepted activity should
// promote an existing conversation to the top of the drawer.
export function updateHistory(list: History, id: string, title?: string): History {
  if (!list.enabled) return list;
  const index = list.sessions.findIndex((s) => s.id === id);
  const item = list.sessions[index];
  if (title !== undefined && item?.title === title) return list;
  if (title === undefined && index === 0) return list;
  const sessions = [...list.sessions];
  if (item && title !== undefined) sessions[index] = { ...item, title };
  else {
    if (item) sessions.splice(index, 1);
    sessions.unshift(item ?? { id, title: title ?? '', message_count: 0 });
  }
  return { ...list, sessions };
}
