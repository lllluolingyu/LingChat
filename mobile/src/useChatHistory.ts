import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, request } from './api';
import { freshness, ReadSlot } from './reads';
import { updateHistory, type History } from './content';
import { saveTitles } from './preview';
import type { Me, Link } from './protocol';
import type { Timings } from './timings';

type Options = {
  link: Link;
  enabled: boolean;
  connectionGeneration: number;
  me?: Me;
  saved?: History;
  profileChanged: () => void;
  expired: () => void;
  timings: Timings;
};

// The list belongs to the paired profile, not to any one chat visit.
// Preload titles only. Attaching another viewer would displace the live chat.
export function useChatHistory({
  enabled,
  connectionGeneration,
  link,
  me,
  saved,
  profileChanged,
  expired,
  timings,
}: Options) {
  const [slot] = useState(() => new ReadSlot<History>(freshness.history));
  const [visible, setVisible] = useState(false);
  const [live, setList] = useState<History>();
  const list = live ?? saved;
  const pending = useRef<Array<[string, string?]> | undefined>(undefined);
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const opened = useRef(0);

  const load = useCallback(
    async (mode: 'open' | 'pull' | 'preload') => {
      if (!enabled || !me) return;
      if (mode === 'pull') setRefreshing(true);
      if (mode !== 'preload') setError('');
      try {
        const result = await slot.read(async () => {
          const start = performance.now();
          const updates: Array<[string, string?]> = [];
          pending.current = updates;
          try {
            const data = await request<History>(link, '/sessions');
            timings.record(mode === 'preload' ? 'History preload' : 'History', start);
            return updates.reduce((result, args) => updateHistory(result, ...args), data);
          } finally {
            if (pending.current === updates) pending.current = undefined;
          }
        }, mode === 'pull');
        if (!result) return;
        if (result.profile_id !== me.profile_id) return profileChanged();
        setList(result);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return expired();
        if (mode !== 'preload')
          setError(err instanceof Error ? err.message : 'Could not load chats.');
      } finally {
        if (mode === 'pull') setRefreshing(false);
      }
    },
    [enabled, link, me, profileChanged, expired, slot, timings],
  );

  useEffect(() => {
    if (!enabled) return;
    const timer = setTimeout(() => void load('preload'), 650);
    return () => clearTimeout(timer);
  }, [enabled, load]);
  useEffect(() => {
    return () => {
      slot.cancel();
      pending.current = undefined;
    };
  }, [connectionGeneration, slot]);
  useEffect(() => {
    if (visible && enabled) void load('open');
  }, [visible, enabled, load]);
  useEffect(() => {
    if (live && me) void saveTitles(link, me, live);
  }, [live, link, me]);

  const open = useCallback(() => {
    opened.current = performance.now();
    setVisible(true);
  }, []);
  useEffect(() => {
    if (visible && list && opened.current) {
      timings.record('Drawer ready', opened.current);
      opened.current = 0;
    }
  }, [visible, list, timings]);
  const refresh = useCallback(() => void load('pull'), [load]);
  const note = useCallback(
    (id: string, title?: string) => {
      pending.current?.push([id, title]);
      const current = slot.value;
      if (!current) return;
      const next = updateHistory(current, id, title);
      // A first message gives Home a title. Recheck it on the next open.
      if (title === undefined && !next.sessions[0]?.title) slot.expire();
      if (next !== current) {
        slot.value = next;
        setList(next);
      }
    },
    [slot],
  );
  return useMemo(
    () => ({
      visible,
      open,
      setVisible,
      list,
      refreshing,
      error,
      refresh,
      note,
      cached: !!saved && !live,
    }),
    [visible, open, list, refreshing, error, refresh, note, saved, live],
  );
}
