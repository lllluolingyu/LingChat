import { Steering } from './steering.ts';
import { displayRows, type AttachmentInfo, type Frame, type Row } from './protocol.ts';

type Snapshot = {
  base: Row[];
  cursor?: string;
  visible: Row[];
  title?: string;
  offsetY?: number;
};
type Pending = { row: Row; previous: number };

function confirmed(row: Row) {
  return !row.delivery || row.delivery.state === 'sent';
}

// Count only matching user submissions. An identical earlier message, a
// monitor event, or a reply quoting the user can't account for a new send.
function occurrences(rows: Row[], target: Row) {
  const files = target.attachments ?? [];
  let count = 0;
  for (const row of rows) {
    if (row.role !== 'user' || row.synthetic || !confirmed(row)) continue;
    if (row.text !== target.text || (row.attachments?.length ?? 0) !== files.length) continue;
    // Home classifies the bytes, so the phone's "file" can come back as "text".
    if (
      files.every(
        (file, i) =>
          file.name === row.attachments?.[i].name && file.size === row.attachments[i].size,
      )
    )
      count++;
  }
  return count;
}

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
  readonly steering = new Steering();
  private entries = new Map<string, Snapshot>();
  // Keep outstanding labels across viewer changes and long suspensions,
  // separate from the verified history cursor.
  private pending = new Map<string, Pending>();
  // Draft arrays are replaced on every edit. A late receipt can only clear
  // the exact selection, even when two files have the same name and size.
  private selections = new WeakMap<AttachmentInfo[], string>();

  track(session: string, id: string, row: Row, before: Row[]) {
    const [safe] = displayRows([row]);
    if (row.attachments?.length) this.selections.set(row.attachments, id);
    this.pending.set(session, {
      row: { ...safe, delivery: { id, state: 'unconfirmed' } },
      previous: occurrences(before, safe),
    });
    if (this.pending.size > 4) this.pending.delete(this.pending.keys().next().value!);
  }

  outstanding(session: string | null) {
    return session ? this.pending.get(session)?.row : undefined;
  }

  settle(session: string | null, id?: string) {
    const row = this.outstanding(session);
    if (!session || !id || row?.delivery?.id !== id) return;
    this.pending.delete(session);
    return row;
  }

  // Reconcile against the complete, merged history before restoring a local
  // bubble. Only a matching ID authorizes clearing a file selection or draft.
  resume(hello: Frame) {
    const frame = this.merge(hello);
    const session = frame.session;
    const pending = session && this.pending.get(session);
    if (!session || !pending) return { frame };
    const { row, previous } = pending;
    const id = row.delivery!.id;
    if (frame.last_client_id === id || frame.recent_client_ids?.includes(id))
      return { frame, accepted: this.settle(session, id) };
    if (frame.history && occurrences(frame.history.messages, row) > previous) {
      // Home may have restarted and lost its receipt window. Its transcript
      // already contains this occurrence, so never append it again.
      this.pending.delete(session);
      return { frame };
    }
    return { frame: { ...frame, unconfirmed: row } };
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
      this.entries.set(id, {
        base,
        cursor: history.cursor,
        visible: base,
        title: frame.title,
        offsetY: offset ? saved?.offsetY : undefined,
      });
      if (this.entries.size > 4) this.entries.delete(this.entries.keys().next().value!);
    }
    return { ...frame, history: { ...history, messages: base } };
  }

  scroll(session: string | null, offsetY?: number) {
    const entry = this.get(session);
    if (entry) entry.offsetY = offsetY;
  }

  display(session: string | null, rows: Row[]) {
    if (!session) return;
    const entry = this.entries.get(session);
    if (!entry) return;
    const visible = rows.filter((row) => row.role !== 'note' && confirmed(row));
    if (fitsCache(visible)) entry.visible = visible;
    else this.entries.delete(session);
  }
}
