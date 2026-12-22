import { displayRows, type Frame, type Row } from './protocol.ts';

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
    const visible = rows.filter((row) => row.role !== 'note');
    if (fitsCache(visible)) entry.visible = visible;
    else this.entries.delete(session);
  }
}
