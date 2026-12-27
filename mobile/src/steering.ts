import type { Chat, Frame } from './protocol.ts';

type Instruction = { client_id: string; text: string };
type Pending = Instruction & { queued: boolean; own: boolean };
type Update = { pending?: Pending; draft?: string; notice?: string };
const validId = (id?: string): id is string =>
  typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);

export function canSteer(chat: Chat, draft: string) {
  return (
    chat.canSteer === true &&
    chat.running &&
    validId(chat.turnId) &&
    !chat.checkingStatus &&
    !chat.approvals.length &&
    !!draft.trim() &&
    draft.length <= 30000 &&
    !/^\s*\/(compact|status)(?:@\S+)?(?:\s|$)/i.test(draft)
  );
}

function queued(frame: Frame) {
  const item = frame.queued_steer;
  if (
    frame.can_steer === true &&
    frame.running &&
    item &&
    validId(item.client_id) &&
    typeof item.text === 'string' &&
    item.text.trim() &&
    item.text.length <= 30000
  )
    return { client_id: item.client_id, text: item.text };
}

// Memory only. A reconnect resolves each pending instruction against the
// server's queue and receipts. Acknowledgements never trigger another send.
export class Steering {
  private pending = new Map<string, Pending>();

  get(id: string | null) {
    return id ? this.pending.get(id) : undefined;
  }

  private save(id: string, pending: Pending) {
    this.pending.set(id, pending);
    if (this.pending.size > 4) this.pending.delete(this.pending.keys().next().value!);
    return pending;
  }

  submit(id: string, item: Instruction) {
    return this.save(id, {
      client_id: item.client_id,
      text: item.text,
      queued: false,
      own: true,
    });
  }

  receive(id: string, frame: Frame, draft: string): Update | undefined {
    const item = this.pending.get(id);
    const hello = frame.type === 'hello';
    const waiting = hello ? queued(frame) : undefined;
    const update: Update = {};
    if (waiting) {
      update.pending = this.save(id, {
        ...waiting,
        queued: true,
        own: item?.client_id === waiting.client_id && item.own,
      });
      if (!item || waiting.client_id === item.client_id) return update;
    }
    if (!item) return;
    const match = item.client_id === frame.client_id;
    if (match && frame.type === 'steer_queued')
      return { pending: this.save(id, { ...item, queued: true }) };
    const end = frame.type === 'turn_end';
    const accepted =
      (match && ['steer_started', 'steer_received'].includes(frame.type)) ||
      ((hello || end) &&
        (frame.last_client_id === item.client_id ||
          frame.recent_client_ids?.includes(item.client_id)));
    if (
      !accepted &&
      !hello &&
      !end &&
      !(match && ['steer_returned', 'steer_rejected'].includes(frame.type))
    )
      return;
    if (!waiting) this.pending.delete(id);
    if (accepted) {
      if (item.own && draft === item.text) update.draft = '';
    } else {
      if (draft !== item.text) update.draft = draft ? item.text + '\n' + draft : item.text;
      update.notice =
        frame.type === 'steer_returned'
          ? 'Instruction returned to your draft.'
          : 'Check the conversation before sending this draft again.';
    }
    return update;
  }
}
