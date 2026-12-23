import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { timeline, sessionKey, type Me, type Agenda, type Link } from './protocol';
import { currentDay, usableView, type History, type SavedView } from './content';
import { freshness } from './reads';

const slot = 'lingchat.preview.v1';
const titles = 'lingchat.titles.v1';
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
const fits = (data: string) => new TextEncoder().encode(data).length <= 1800;

function owner(link: Link) {
  return digestStringAsync(
    CryptoDigestAlgorithm.SHA256,
    JSON.stringify([link.origin, link.token]),
  );
}

export async function lastSession(info: Me) {
  const id = await SecureStore.getItemAsync(sessionKey(info)).catch(() => null);
  return id && /^[a-f0-9]{32}$/.test(id) ? id : null;
}

// Serialize small local writes so that a late refresh cannot undo a forget.
let writes: Promise<void> = Promise.resolve();
export function updatePreview(link?: Link, me?: Me, agenda?: Agenda) {
  writes = writes
    .then(async () => {
      if (!link || !me) {
        await Promise.allSettled([slot, titles].map((key) => SecureStore.deleteItemAsync(key)));
        return;
      }
      const { id, profile, profile_id, today, inbox, expires } = me;
      const preview: SavedView = {
        owner: await owner(link),
        me: { id, profile, profile_id, today, inbox, expires },
        saved: Date.now(),
      };
      if (agenda && !agenda.incomplete?.length) {
        preview.agenda = {
          date: agenda.date,
          timezone: agenda.timezone,
          time: agenda.as_of.slice(11, 16),
          entries: timeline(agenda, preview.saved)
            .filter((e) => !e.elapsed && (!e.until || e.until > preview.saved))
            .slice(0, 3)
            .map(({ time, title, until }) => ({
              time,
              title: Array.from(title).slice(0, 60).join(''),
              until,
            })),
        };
      }
      if (!fits(JSON.stringify(preview))) delete preview.agenda;
      const data = JSON.stringify(preview);
      if (fits(data)) await SecureStore.setItemAsync(slot, data, options);
      else await SecureStore.deleteItemAsync(slot);
    })
    .catch(() => {});
  return writes;
}

// The server's session records also contain paths and metadata. Persist only
// the fields used by the drawer, in a separate bounded device-only entry.
export function saveTitles(link: Link, me: Me, list: History) {
  writes = writes
    .then(async () => {
      if (!list.enabled || !list.sessions.length) return SecureStore.deleteItemAsync(titles);
      const index = {
        owner: await owner(link),
        key: sessionKey(me),
        saved: Date.now(),
        sessions: list.sessions
          .slice(0, 8)
          .map(({ id, title }) => ({ id, title: Array.from(title).slice(0, 48).join('') })),
      };
      while (index.sessions.length && !fits(JSON.stringify(index))) index.sessions.pop();
      if (index.sessions.length)
        await SecureStore.setItemAsync(titles, JSON.stringify(index), options);
      else await SecureStore.deleteItemAsync(titles);
    })
    .catch(() => {});
  return writes;
}

export type Preview = SavedView & { history?: History; session: string | null };
export async function readPreview(link: Link): Promise<Preview | undefined> {
  try {
    const [raw, recent, expected] = await Promise.all([
      SecureStore.getItemAsync(slot),
      SecureStore.getItemAsync(titles).catch(() => null),
      owner(link),
    ]);
    if (!raw) return;
    const saved: SavedView = JSON.parse(raw);
    if (!usableView(saved, expected)) return;
    if (saved.agenda && !currentDay(saved.agenda)) delete saved.agenda;
    const preview: Preview = { ...saved, session: await lastSession(saved.me) };
    if (recent) {
      try {
        const index = JSON.parse(recent);
        const age = Date.now() - index.saved;
        if (
          index.owner === expected &&
          index.key === sessionKey(saved.me) &&
          age >= 0 &&
          age < freshness.device &&
          Array.isArray(index.sessions) &&
          index.sessions.length <= 8 &&
          index.sessions.every(
            (item: { id: string; title: string }) =>
              /^[a-f0-9]{32}$/.test(item.id) && typeof item.title === 'string',
          )
        ) {
          preview.history = {
            enabled: true,
            profile_id: saved.me.profile_id,
            sessions: index.sessions.map(({ id, title }: { id: string; title: string }) => ({
              id,
              title,
              message_count: 0,
            })),
          };
        }
      } catch {
        // A damaged title index does not invalidate Today.
      }
    }
    return preview;
  } catch {
    // Cache failures must not block a fresh authenticated request.
  }
}
