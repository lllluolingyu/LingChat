import { displayRows, type AttachmentInfo, type Frame, type Row } from './protocol.ts';

type Snapshot = { base: Row[]; cursor?: string; visible: Row[] };

function fitsCache(rows: Row[]) {
  let size = 0;
  for (const row of rows) {
    size += row.text.length;
    for (const file of row.attachments ?? []) size += file.name.length;
    if (size > 1_000_000) return false;
  }
  return true;
}

// Scoped to a single Remote component (one device and profile). Cache display
// text and attachment labels in memory only. Never cache bytes or tool data.
export class ChatCache {
  private entries = new Map<string, Snapshot>();
  // A view unmounts when iOS backgrounds the app. Keep the outstanding
  // label across that transition, separate from the verified history cursor.
  private pending = new Map<string, Row>();
  // Draft arrays are replaced on every edit. A late receipt can only clear
  // the exact selection, even when two files have the same name and size.
  private selections = new WeakMap<AttachmentInfo[], string>();

  track(session: string, id: string, row: Row) {
    const [safe] = displayRows([row]);
    if (row.attachments?.length) this.selections.set(row.attachments, id);
    this.pending.set(session, { ...safe, delivery: { id, state: 'unconfirmed' } });
    if (this.pending.size > 4) this.pending.delete(this.pending.keys().next().value!);
  }

  outstanding(session: string | null) {
    return session ? this.pending.get(session) : undefined;
  }

  settle(session: string | null, id?: string) {
    const row = this.outstanding(session);
    if (!session || !id || row?.delivery?.id !== id) return;
    this.pending.delete(session);
    return row;
  }

  matchesSelection(files: AttachmentInfo[], id: string) {
    return this.selections.get(files) === id;
  }

  get(session: string | null) {
    return session ? this.entries.get(session) : undefined;
  }

  merge(frame: Frame): Frame {
    const id = frame.session;
    const history = frame.history;
    if (!id || !history) return frame;
    const saved = this.get(id);
    const offset = history.offset ?? 0;
    if (offset && (!saved || saved.base.length !== offset)) {
      this.entries.delete(id);
      throw Error('History changed');
    }
    const messages = offset && saved ? saved.base.concat(history.messages) : history.messages;
    const base = displayRows(messages);
    this.entries.delete(id);
    if (fitsCache(base)) {
      this.entries.set(id, { base, cursor: history.cursor, visible: base });
      if (this.entries.size > 4) this.entries.delete(this.entries.keys().next().value!);
    }
    return { ...frame, history: { ...history, messages: base } };
  }

  display(session: string | null, rows: Row[]) {
    if (!session) return;
    const entry = this.entries.get(session);
    if (!entry) return;
    const visible = rows.filter(
      (row) => row.role !== 'note' && (!row.delivery || row.delivery.state === 'sent'),
    );
    if (fitsCache(visible)) entry.visible = visible;
    else this.entries.delete(session);
  }
}
