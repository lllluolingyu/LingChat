// Pure wire handling shared with the Node contract tests. Never put credentials in URLs.
import { readChoices, readPicker, type ModelOption, type ModelPicker } from './models.ts';

export type Link = { origin: string; token: string };
export type Invite = { origin: string; ticket: string };
export type Claim = {
  profile: string;
  poll: string;
  code: string;
  expires_in: number;
};
export type Me = {
  id: string;
  profile: string;
  profile_id?: string;
  expires: number;
  today: boolean;
  inbox: boolean;
  health?: boolean;
};
// A device stays paired across profile switches. Keep the last conversation
// specific to its session store, and support older single-profile servers.
export function sessionKey(me: Pick<Me, 'id' | 'profile_id'>): string {
  return 'session.' + me.id + (me.profile_id ? '.' + me.profile_id : '');
}
export type Session = { id: string; title: string; message_count: number };
export type Notice = {
  id: string;
  body: string;
  created: number;
  read_at: number | null;
};
export type Inbox = { notifications: Notice[]; unread?: number };
export type Agenda = {
  date: string;
  timezone: string;
  as_of: string;
  incomplete: string[];
  calendar?: {
    events?: {
      title: string;
      start: string;
      end: string;
      timing: string;
      conflict: boolean | null;
    }[];
  };
  reminders?: { items?: { at: string; label: string; state: string }[] };
  tasks?: Record<string, { tasks: { title: string; id: number }[] }>;
  home?: {
    service?: string;
    scan_recent?: boolean;
    pending_after_failure?: number;
    paused_deliveries?: number;
  };
};
export const api = '/api/mobile/v1';
const key = /^[A-Za-z0-9_-]{43}$/;
export function isOrigin(s: unknown): s is string {
  if (typeof s !== 'string' || s.length > 300) return false;
  const match = /^https:\/\/(\[[a-f0-9:]+\]|[a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/.exec(s);
  if (!match || (match[2] && (+match[2] > 65535 || match[2] === '443'))) return false;
  return match[1].startsWith('[')
    ? match[1].includes(':')
    : match[1].split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
}
// Direct and relay invitations pin the computer's public key. Keep credentials
// inside the encrypted channel and out of the WebSocket upgrade.
export function wifiTarget(value: unknown) {
  if (typeof value !== 'string' || value.length > 200) return null;
  const match = /^lingchat-wifi:\/\/(\d+\.\d+\.\d+\.\d+):([1-9]\d{3,4})\/([0-9a-f]{64})(?:\.([0-9a-f]{64}))?$/.exec(
    value,
  );
  if (!match || +match[2] < 1024 || +match[2] > 65535) return null;
  const parts = match[1].split('.');
  if (parts.some((p) => +p > 255 || String(+p) !== p)) return null;
  const [a, b] = parts.map(Number);
  if (!(
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  ))
    return null;
  return { address: match[1] + ':' + match[2], pin: match[3], signingPin: match[4] };
}
export function relayTarget(value: unknown) {
  if (typeof value !== 'string' || value.length > 500) return null;
  const match = /^lingchat-relay:\/\/([^/]+)\/([a-zA-Z0-9_-]{43})\/([0-9a-f]{64})(?:\.([0-9a-f]{64}))?$/.exec(value);
  if (!match || !isOrigin('https://' + match[1])) return null;
  return { address: match[1], route: match[2], pin: match[3], signingPin: match[4] };
}
export function channelTarget(origin: unknown) {
  return wifiTarget(origin) ?? relayTarget(origin);
}
export function serverLabel(origin: string) {
  const relay = relayTarget(origin);
  if (relay) return 'Relay · ' + relay.address;
  const wifi = wifiTarget(origin);
  return wifi ? 'Private network · ' + wifi.address : origin;
}
export function invitation(text: string): Invite {
  let data;
  try {
    // iOS can substitute typographic quotes during manual entry.
    data = text.length < 1024 && JSON.parse(text.replace(/[“”]/g, '"'));
  } catch {}
  if (
    !(
      (data?.type === 'lingchat-pair-v1' && isOrigin(data.origin)) ||
      (data?.type === 'lingchat-pair-wifi-v2' && wifiTarget(data.origin)?.signingPin) ||
      (data?.type === 'lingchat-pair-relay-v2' && relayTarget(data.origin)?.signingPin)
    ) ||
    typeof data.ticket !== 'string' ||
    !key.test(data.ticket)
  )
    throw new Error('Scan a LingChat pairing code or paste the entire invitation.');
  return { origin: data.origin, ticket: data.ticket };
}
export function validLink(value: unknown): value is Link {
  const v = value as Partial<Link> | null;
  return (
    !!v &&
    (isOrigin(v.origin) || !!channelTarget(v.origin)) &&
    typeof v.token === 'string' &&
    key.test(v.token)
  );
}
export function socketOptions(link: Link, id: string | null) {
  if (!validLink(link) || !isOrigin(link.origin) || (id !== null && !/^[0-9a-f]{32}$/.test(id)))
    throw new Error('Invalid connection.');
  return {
    url: link.origin.replace('https:', 'wss:') + api + '/ws' + (id ? '?session=' + id : ''),
    headers: { Authorization: 'Bearer ' + link.token, origin: link.origin },
  };
}
export type AttachmentInfo = {
  name: string;
  size: number;
  kind: string;
};
export type DeliveryState = 'sending' | 'sent' | 'failed' | 'unconfirmed';
type Delivery = { id: string; state: DeliveryState };
export type Row = {
  role: 'assistant' | 'user' | 'note';
  text: string;
  seq?: number;
  attachments?: AttachmentInfo[];
  synthetic?: boolean;
  delivery?: Delivery;
};
// Use stored message sequences. A tool exchange may occupy several invisible rows.
export function displayRows(messages: Row[]): Row[] {
  const rows: Row[] = [];
  for (const m of messages) {
    if (m.role === 'assistant' && m.text) {
      const row: Row = { role: 'assistant', text: m.text };
      if (m.seq !== undefined && Number.isSafeInteger(m.seq) && m.seq >= 0) row.seq = m.seq;
      rows.push(row);
    } else if (m.role === 'user') {
      const row: Row = { role: 'user', text: m.text || '' };
      if (m.synthetic) row.synthetic = true;
      if (m.attachments?.length)
        row.attachments = m.attachments.map(({ name, size, kind }) => ({ name, size, kind }));
      else if (!row.text) row.text = 'Attachment';
      rows.push(row);
    }
  }
  return rows;
}
export type Approval = {
  id: string;
  command: string;
  runner?: string;
  network?: boolean;
  kind: string;
};
export type CommandHint = {
  name: string;
  description: string;
  kind?: string;
  argument_hint?: string;
  completion?: 'insert' | 'submit';
};

export function runsOnSelection(command: CommandHint): boolean {
  return (
    command.completion === 'submit' ||
    (command.completion == null && command.kind === 'session' && !command.argument_hint)
  );
}
export function isStatusCommand(commands: CommandHint[], text: string) {
  return (
    /^\/status(?:@[^\s]+)?(?:\s|$)/i.test(text) &&
    commands.some((c) => c.name === '/status' && c.kind === 'session')
  );
}
export type SessionStatus = {
  model: string;
  profile: string;
  runtime: string;
  session: string | null;
  tokens: number;
  max_tokens: number;
  messages: number;
  max_messages: number;
  tools: number;
  compact_tokens: number | null;
  compact_messages: number | null;
  input_tokens: number | null;
  cached_tokens: number | null;
  context_measured?: boolean | null;
  session_input_tokens?: number | null;
  session_cached_tokens?: number | null;
  compaction_count?: number | null;
  last_compact_seconds_ago?: number | null;
  last_compact_before_tokens?: number | null;
  last_compact_after_tokens?: number | null;
};
export type StatusReply = { text: string; data?: SessionStatus };
export function commandHints(commands: CommandHint[], draft: string): CommandHint[] {
  if (!/^\/[^\s]*$/.test(draft)) return [];
  const prefix = draft.toLowerCase();
  const matches = commands.filter((c) => c.name.startsWith(prefix));
  const priority = (c: CommandHint) => {
    if (c.name === prefix) return 2;
    return c.name === '/status' || c.name === '/compact' ? 1 : 0;
  };
  return matches.sort((a, b) => priority(b) - priority(a)).slice(0, 3);
}
export type Frame = {
  type: string;
  title?: string;
  client_id?: string;
  last_client_id?: string;
  recent_client_ids?: string[];
  active_command?: string;
  unconfirmed?: Row;
  state?: DeliveryState;
  can_fork?: boolean;
  can_select_model?: boolean;
  can_steer?: boolean;
  turn_id?: string;
  steered?: boolean;
  queued_steer?: { client_id: string; text: string };
  choices?: unknown;
  has_history?: boolean;
  requires_consent?: boolean;
  destination_reason?: string;
  picker?: unknown;
  error?: string | null;
  seq?: number;
  attachments?: AttachmentInfo[];
  profile_id?: string;
  commands?: CommandHint[];
  status?: SessionStatus;
  text?: string;
  session?: string;
  running?: boolean;
  history?: { messages: Row[]; cursor?: string; offset?: number };
  replay?: Frame[];
  approvals?: Approval[];
  message?: string;
  id?: string;
  command?: string;
  name?: string;
  kind?: string;
  runner?: string;
  network?: boolean;
  ok?: boolean;
  partial_content?: string;
};
export type Chat = {
  canSteer?: boolean;
  turnId?: string;
  setup?: { choices: ModelOption[]; history: boolean; requiresConsent: boolean; reason?: 'changed' | 'unknown' };
  picker?: ModelPicker;
  switching: boolean;
  modelError?: string;
  status?: StatusReply;
  statusDelivery?: Delivery;
  checkingStatus: boolean;
  rows: Row[];
  partial: string;
  running: boolean;
  tool: string;
  approvals: Approval[];
};
export const empty: Chat = {
  switching: false,
  checkingStatus: false,
  statusDelivery: undefined,
  rows: [],
  partial: '',
  running: false,
  tool: '',
  approvals: [],
};
function history(f: Frame): Chat {
  const rows = displayRows(f.history?.messages ?? []);
  if (f.active_command === '/compact') rows.push({ role: 'user', text: '/compact' });
  const chat = {
    ...empty,
    rows,
    running: !!f.running,
    turnId: f.running && !f.active_command ? f.turn_id : undefined,
    canSteer: f.can_steer === true,
  };
  if (f.unconfirmed) {
    if (isStatusCommand(f.commands ?? [], f.unconfirmed.text))
      chat.statusDelivery = f.unconfirmed.delivery;
    else rows.push(f.unconfirmed);
  }
  return chat;
}

// Match the exact submission. A late frame, a model error or a Stop must
// never change a settled receipt or confirm another message.
function updateDelivery(chat: Chat, f: Frame): Chat {
  const { client_id, state } = f;
  if (!client_id || (state !== 'sent' && state !== 'failed' && state !== 'unconfirmed'))
    return chat;
  const pending = (d?: Delivery) =>
    d?.id === client_id && (d.state === 'sending' || d.state === 'unconfirmed');
  const delivery = { id: client_id, state };
  if (pending(chat.statusDelivery)) return { ...chat, statusDelivery: delivery };
  const index = chat.rows.findLastIndex((row) => pending(row.delivery));
  if (index < 0) return chat;
  const rows = chat.rows.slice();
  rows[index] = { ...rows[index], delivery };
  const turnId =
    chat.running &&
    state === 'sent' &&
    !/^\/(status|compact)(?:@\S+)?(?:\s|$)/i.test(rows[index].text.trim())
      ? client_id
      : undefined;
  return { ...chat, rows, turnId };
}

export function reduce(chat: Chat, f: Frame): Chat {
  const append = (role: Row['role'], text: string): Chat => ({
    ...chat,
    rows: chat.rows.concat(
      role === 'note'
        ? [{ role, text }]
        : displayRows([{ role, text, seq: f.seq, attachments: f.attachments }]),
    ),
  });
  switch (f.type) {
    case 'model_setup':
      return {
        ...empty,
        setup: {
          choices: readChoices(f.choices),
          history: f.has_history === true,
          requiresConsent: f.requires_consent === true,
          ...(f.destination_reason === 'changed' || f.destination_reason === 'unknown'
            ? { reason: f.destination_reason } : {}),
        },
      };
    case 'hello':
      return {
        ...(f.replay ?? []).reduce(reduce, history(f)),
        approvals: f.approvals ?? [],
        picker: f.can_select_model === true ? readPicker(f.picker) : undefined,
      };
    case 'steer_started':
    case 'monitor':
      return {
        ...history(f),
        running: true,
        turnId: f.type === 'steer_started' ? f.client_id : f.turn_id,
        canSteer: chat.canSteer,
        picker: chat.picker,
        switching: chat.switching,
      };
    case 'model_pending':
      return { ...chat, switching: true, modelError: undefined };
    case 'model_state': {
      if (!chat.switching) return chat;
      const picker = readPicker(f.picker);
      return {
        ...chat,
        picker,
        switching: false,
        modelError:
          typeof f.error === 'string' && f.error
            ? f.error
            : picker
              ? undefined
              : 'Model controls are unavailable. Reconnect to refresh.',
      };
    }
    case 'dismiss_model_error':
      return { ...chat, modelError: undefined };
    case 'model_disconnected':
      return {
        ...chat,
        setup: undefined,
        picker: undefined,
        switching: false,
        modelError: undefined,
      };
    case 'sent': {
      const delivery: Delivery | undefined = f.client_id
        ? { id: f.client_id, state: 'sending' }
        : undefined;
      if (f.command === '/status')
        return { ...chat, running: true, checkingStatus: true, statusDelivery: delivery };
      const next = append('user', f.text!);
      if (delivery) next.rows[next.rows.length - 1].delivery = delivery;
      return { ...next, statusDelivery: undefined, running: true };
    }
    case 'delivery':
      return updateDelivery(chat, f);
    case 'dismiss_status':
      return { ...chat, status: undefined };
    case 'text':
      return { ...chat, partial: chat.partial + (f.text ?? ''), tool: '' };
    case 'stream_retry':
      return { ...chat, partial: '' };
    case 'tool_call':
      return { ...chat, tool: f.name ?? '' };
    case 'tool_result':
      return { ...chat, tool: '' };
    case 'final': {
      const text = f.text || chat.partial;
      if (f.command === '/status') {
        return {
          ...chat,
          status: { text, data: f.status },
          tool: '',
          partial: '',
        };
      }
      return {
        ...(text ? append(f.command ? 'note' : 'assistant', text) : chat),
        turnId: undefined,
        partial: '',
        tool: '',
      };
    }
    case 'confirm':
      if (!f.id || !f.command || chat.approvals.some((a) => a.id === f.id)) return chat;
      return {
        ...chat,
        approvals: [
          ...chat.approvals,
          {
            id: f.id,
            command: f.command,
            runner: f.runner,
            ...(typeof f.network === "boolean" ? {network:f.network} : {}),
            kind: f.kind ?? 'action',
          },
        ],
      };
    case 'answered':
      return {
        ...chat,
        approvals: chat.approvals.filter((a) => a.id !== f.id),
      };
    case 'cancelled':
      return {
        ...(f.steered ? chat : append('note', 'Stopped')),
        turnId: undefined,
        partial: '',
        approvals: [],
        tool: '',
      };
    case 'error':
      return {
        ...append('note', f.message || 'Could not complete this request.'),
        turnId: undefined,
        partial: '',
      };
    case 'turn_end':
      return {
        ...updateDelivery(chat, {
          type: 'delivery',
          client_id: f.last_client_id,
          state: 'sent',
        }),
        statusDelivery: undefined,
        running: false,
        turnId: undefined,
        checkingStatus: false,
        partial: '',
        tool: '',
        approvals: [],
      };
    default:
      return chat;
  }
}

export function timeline(data: Agenda, now?: number) {
  const events = (data.calendar?.events ?? []).map((e) => ({
    title: e.title,
    time: e.timing === 'all_day' ? 'All day' : e.start.slice(11, 16),
    detail:
      e.timing === 'unknown'
        ? 'Time unverified'
        : e.conflict
          ? 'Overlap'
          : e.end.includes('T')
            ? 'Until ' + e.end.slice(11, 16)
            : '',
    elapsed:
      e.timing === 'elapsed' ||
      (now !== undefined &&
        ['upcoming', 'in_progress'].includes(e.timing) &&
        Date.parse(e.end) <= now),
    next: e.timing === 'upcoming' && (now === undefined || Date.parse(e.start) > now),
    startsAt: Date.parse(e.start),
    until: ['upcoming', 'in_progress'].includes(e.timing) ? Date.parse(e.end) : undefined,
    kind: 'event' as const,
  }));
  const reminders = (data.reminders?.items ?? []).map((r) => ({
    title: r.label,
    time: r.at.slice(11, 16),
    detail: r.state === 'pending' ? 'Pending' : 'Reminder',
    elapsed: false,
    next: false,
    startsAt: Date.parse(r.at),
    until: Date.parse(r.at),
    kind: 'reminder' as const,
  }));
  return [...events, ...reminders].sort((a, b) =>
    (a.time === 'All day' ? '' : a.time).localeCompare(b.time === 'All day' ? '' : b.time),
  );
}

// A draft still needs to be sent and approved. Leave the time open if
// a ten-minute warning would already be in the past.
export function eventReminder(event: ReturnType<typeof timeline>[number], now: number) {
  const label = JSON.stringify(event.title) + ' at ' + event.time + ' today';
  return event.startsAt - now > 10 * 60_000
    ? 'Remind me 10 minutes before ' + label + '.'
    : 'Remind me about ' + label + ' at ';
}
