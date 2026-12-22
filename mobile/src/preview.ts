import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { timeline, type Me, type Agenda, type Link } from './protocol';

const slot = 'lingchat.preview.v1';
const options = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
type Preview = {
  owner: string;
  profile: string;
  saved: number;
  expires: number;
  date: string;
  timezone: string;
  time: string;
  entries: { time: string; title: string }[];
};

function owner(link: Link) {
  return digestStringAsync(
    CryptoDigestAlgorithm.SHA256,
    JSON.stringify([link.origin, link.token]),
  );
}

// Serialize small local writes so that a late refresh cannot undo a forget.
let writes: Promise<void> = Promise.resolve();
export function updatePreview(link?: Link, me?: Me, agenda?: Agenda) {
  writes = writes
    .then(async () => {
      if (!link || !me || !agenda || agenda.incomplete?.length) {
        await SecureStore.deleteItemAsync(slot);
        return;
      }
      const preview: Preview = {
        owner: await owner(link),
        profile: me.profile,
        saved: Date.now(),
        expires: me.expires * 1000,
        date: agenda.date,
        timezone: agenda.timezone,
        time: agenda.as_of.slice(11, 16),
        entries: timeline(agenda)
          .filter((e) => !e.elapsed)
          .slice(0, 3)
          .map(({ time, title }) => ({ time, title: Array.from(title).slice(0, 60).join('') })),
      };
      const data = JSON.stringify(preview);
      if (new TextEncoder().encode(data).length <= 1800)
        await SecureStore.setItemAsync(slot, data, options);
      else await SecureStore.deleteItemAsync(slot);
    })
    .catch(() => {});
  return writes;
}

export async function readPreview(link: Link): Promise<Preview | undefined> {
  try {
    const raw = await SecureStore.getItemAsync(slot);
    if (!raw) return;
    const saved: Preview = JSON.parse(raw);
    const now = Date.now();
    if (
      saved.owner !== (await owner(link)) ||
      now >= saved.expires ||
      now < saved.saved ||
      now - saved.saved > 4 * 3600_000
    )
      return;
    const sameDay = new Intl.DateTimeFormat('en', {
      timeZone: saved.timezone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    });
    if (sameDay.format(saved.saved) === sameDay.format(now)) return saved;
  } catch {
    // Cache failures must not block a fresh authenticated request.
  }
}
