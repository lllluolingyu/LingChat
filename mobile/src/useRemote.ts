import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { AppState } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { ApiError, request } from './api';
import { type Agenda, type Inbox, type Me, type Link, sessionKey } from './protocol';
import { useAttachments } from './useAttachments';
import type { DraftFile } from './attachments';
import { disconnect as closeTransport, pauseConnection, resumeConnection } from './connection';
import { AppActivity } from './activity';
import { ChatCache } from './chat-cache';
import { freshness, panelRead, ReadSlot } from './reads';
import { currentDay, matchesProfile } from './content';
import { useChatHistory } from './useChatHistory';
import { linkTimings, Timings } from './timings';
import { lastSession, readPreview, updatePreview, type Preview } from './preview';

export type RemoteOptions = {
  link: Link;
  preview: boolean;
  forget: () => Promise<void>;
  profileChanged: () => void;
};

type Bootstrap = {
  me: Me;
  today?: Agenda;
  inbox?: Inbox;
  unavailable: string[];
};

type Page = 'today' | 'chat' | 'inbox' | 'device';
export function useRemote(
  { link, preview, forget, profileChanged }: RemoteOptions,
  onError: (title: string, message: string) => void,
) {
  const [me, setMe] = useState<Me>();
  const [cache] = useState(() => new ChatCache());
  const [timings] = useState(() => new Timings());
  const [started] = useState(() => performance.now());
  const identity = useRef<Me | undefined>(undefined);
  const [saved, setSaved] = useState<Preview>();
  const restored = useRef<Preview | undefined>(undefined);
  const selected = useRef(false);
  const reconnect = useRef(false);
  const [activity] = useState(() => new AppActivity(AppState.currentState));
  const {
    foreground: active,
    retained,
    generation: connectionGeneration,
  } = useSyncExternalStore(activity.subscribe, activity.snapshot);
  const [requestedPage, setPage] = useState<Page>('today');
  const profile = me ?? saved?.me;
  // Device can open before startup resolves which tabs this profile supports.
  const page = requestedPage === 'today' && profile?.today === false ? 'chat' : requestedPage;
  const [data, setData] = useState<Agenda>();
  const [inbox, setInbox] = useState<Inbox>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState<'auto' | 'pull'>();
  const [draft, edit] = useState('');
  const [focusDraft, setFocusDraft] = useState(false);
  const [session, setSession] = useState<string | null>(null);
  const attachments = useAttachments();
  const drafts = useRef(new Map<string, { text: string; files: DraftFile[] }>());
  const generation = useRef(0);
  const [reads] = useState(() => ({
    today: new ReadSlot<Bootstrap>(freshness.today),
    inbox: new ReadSlot<Inbox & { profile_id?: string }>(freshness.inbox),
    device: new ReadSlot<Me>(freshness.device),
  }));
  const inboxVersion = useRef(0);
  const [marking, setMarking] = useState<string[]>([]);
  const pendingMarks = useRef(new Set<string>());
  const returnTo = useRef<Page>('today');
  const expiredOnce = useRef(false);
  const expired = useCallback(() => {
    if (expiredOnce.current) return;
    expiredOnce.current = true;
    void forget();
    onError(
      'Pair again',
      'The server no longer recognizes this phone. Open Devices on your computer.',
    );
  }, [forget, onError]);
  const remember = useCallback((id: string) => {
    const info = identity.current;
    if (!info) return;
    setSession(id);
    void SecureStore.setItemAsync(sessionKey(info), id).catch(() => {});
  }, []);
  const switchChat = (id: string | null) => {
    selected.current = true;
    setFocusDraft(false);
    if (session) {
      if (draft || attachments.files.length)
        drafts.current.set(session, { text: draft, files: attachments.files });
      else drafts.current.delete(session);
    }
    setSession(id);
    const saved = id ? drafts.current.get(id) : undefined;
    edit(saved?.text ?? '');
    if (id) drafts.current.delete(id);
    // Park the old selection with its session until it is restored or the
    // paired view is closed. A chat switch is not a delivery receipt.
    attachments.replace(saved?.files ?? [], !!session);
    setPage('chat');
  };
  const history = useChatHistory({
    enabled: active && !!me,
    connectionGeneration,
    me,
    saved: saved?.history,
    link,
    timings,
    profileChanged,
    expired,
  });
  // Start the device-only read alongside the network request. This snapshot
  // enables navigation, never a chat connection or an authenticated write.
  useEffect(() => {
    if (!preview) return;
    let stopped = false;
    void readPreview(link).then((view) => {
      if (stopped || !view || identity.current) return;
      restored.current = view;
      setSaved(view);
      setSession(view.session);
    });
    return () => {
      stopped = true;
    };
  }, [link, preview]);
  useEffect(() => {
    if (!saved) return;
    timings.record(saved.agenda ? 'Preview' : 'Saved device', started);
    if (saved.history) timings.record('Cached history', started);
  }, [saved, started, timings]);
  useEffect(() => {
    if (!active || !saved || me) return;
    const until = Math.min(saved.saved + freshness.device, saved.me.expires * 1000);
    const timer = setTimeout(
      () => {
        setSaved(undefined);
        restored.current = undefined;
        selected.current = false;
        setPage('today');
      },
      Math.max(0, until - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [active, saved, me]);

  const loadInbox = useCallback(
    async (force: boolean) => {
      const known = identity.current;
      if (!known?.inbox || pendingMarks.current.size) return;
      const result = await reads.inbox.read(async () => {
        inboxVersion.current++;
        const start = performance.now();
        const next = await request<Inbox & { profile_id?: string }>(link, '/inbox');
        timings.record('Inbox', start);
        return next;
      }, force);
      if (!result || reads.inbox.value !== result) return;
      if (result.profile_id !== known.profile_id) return profileChanged();
      setInbox(result);
    },
    [link, reads, profileChanged, timings],
  );
  const syncInbox = useCallback(
    (changed = false) => {
      // A change during a read or acknowledgement makes its snapshot suspect.
      if (changed) {
        inboxVersion.current++;
        reads.inbox.invalidate();
      }
      if (!activity.snapshot().foreground) return;
      void loadInbox(changed).catch((err) => {
        if (err instanceof ApiError && err.status === 401) expired();
      });
    },
    [loadInbox, expired, reads, activity],
  );
  const agendaChanged = useCallback(() => {
    reads.today.invalidate();
  }, [reads]);

  const refresh = useCallback(
    async (pulled = false) => {
      const n = ++generation.current;
      setLoading(undefined);
      setError('');
      const known = identity.current;
      const verify = reconnect.current;
      reconnect.current = false;
      const today = reads.today.value?.today;
      if (page === 'today' && today && !currentDay(today)) reads.today.expire();
      const target = panelRead(
        page,
        !!known,
        !pulled && page !== 'chat' && reads[page].fresh(),
        verify,
        !!known?.inbox && !reads.inbox.fresh() && !pendingMarks.current.size,
      );
      if (!target) return;
      // Cached tabs remain usable. Reserve a spinner for an explicit pull
      // or a slower first load that has no content yet.
      if (pulled) setLoading('pull');
      const timer =
        !pulled && !reads[target].value && target === page
          ? setTimeout(() => {
              if (n === generation.current) setLoading('auto');
            }, 300)
          : undefined;
      try {
        if (!known || target === 'today') {
          const initial = await reads.today.read(
            async () => {
              const version = inboxVersion.current;
              const started = performance.now();
              const result = await request<Bootstrap>(link, '/bootstrap');
              timings.record(known ? 'Today' : 'Startup', started);
              if (version !== inboxVersion.current || pendingMarks.current.size)
                return { ...result, inbox: undefined };
              return result;
            },
            pulled || (!known && verify),
          );
          if (!initial || reads.today.value !== initial) return;
          const info = initial.me;
          if (known && !matchesProfile(info, known)) return profileChanged();
          if (!known) {
            const last = restored.current ? restored.current.session : await lastSession(info);
            if (reads.today.value !== initial || n !== generation.current) return;
            if (restored.current && !matchesProfile(info, restored.current.me))
              return profileChanged();
            if (!selected.current) setSession(last);
          }
          if (!known || info.expires !== known.expires || info.health !== known.health) {
            identity.current = info;
            setMe(info);
          }
          reads.device.save(info);
          void updatePreview(link, info, initial.today);
          if (initial.today) setData(initial.today);
          if (initial.inbox) {
            reads.inbox.save(initial.inbox);
            setInbox(initial.inbox);
          }
          if (initial.unavailable.length) {
            if (initial.unavailable.includes('today')) reads.today.invalidate();
            if (n === generation.current)
              setError('Could not refresh ' + initial.unavailable.join(', ') + '.');
          }
        } else if (target === 'inbox') {
          await loadInbox(pulled);
        } else {
          const info = await reads.device.read(async () => {
            const start = performance.now();
            const result = await request<Me>(link, '/me');
            timings.record(verify ? 'Reconnect' : 'Device', start);
            return result;
          }, pulled || verify);
          if (info && !matchesProfile(info, known)) return profileChanged();
          if (info && (info.expires !== known.expires || info.health !== known.health)) {
            identity.current = info;
            setMe(info);
          }
        }
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) expired();
        else if (n === generation.current) setError((e as Error).message);
      } finally {
        clearTimeout(timer);
        if (n === generation.current) setLoading(undefined);
      }
    },
    [link, page, expired, profileChanged, timings, reads, loadInbox],
  );
  useEffect(() => {
    const change = (state: string) => {
      if (state === 'background') {
        setFocusDraft(false);
        pauseConnection(link);
      }
      const elapsed = activity.change(state);
      const known = identity.current;
      if (elapsed === undefined || !known) return;
      const retainedChannel = resumeConnection(link, elapsed, (info) => {
        if (!info) expired();
        else if (!matchesProfile(info, known)) profileChanged();
      });
      if (!retainedChannel) reconnect.current = true;
    };
    const sub = AppState.addEventListener('change', change);
    if (AppState.currentState) change(AppState.currentState);
    return () => sub.remove();
  }, [activity, link, expired, profileChanged]);
  useEffect(() => () => activity.dispose(), [activity]);
  // A reattached chat can open the channel in a child's first passive effect.
  // Keep diagnostics registered for the whole pairing, even while suspended.
  useLayoutEffect(() => {
    linkTimings.set(link, timings);
    return () => {
      linkTimings.delete(link);
    };
  }, [link, timings]);
  useEffect(() => {
    if (!retained) return;
    return () => {
      reconnect.current = true;
      for (const slot of Object.values(reads)) slot.cancel();
      closeTransport(link);
    };
  }, [link, retained, connectionGeneration, reads]);
  useEffect(() => {
    if (active) void refresh();
    return () => {
      generation.current++;
    };
  }, [refresh, active, connectionGeneration]);
  useEffect(() => {
    if (!active || !me?.inbox) return;
    // Push is available while viewing Chat. Cover missed events on every
    // tab and wait for a pending bootstrap instead of duplicating its read.
    let timer: ReturnType<typeof setTimeout>;
    function poll() {
      if (!reads.today.loading) syncInbox();
      timer = setTimeout(poll, freshness.inbox);
    }
    timer = setTimeout(poll, reads.inbox.remaining() || (inbox ? 0 : freshness.inbox));
    return () => clearTimeout(timer);
  }, [syncInbox, inbox, me, active, reads]);
  const [, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active || page !== 'today') return;
    // Re-evaluate local time labels and the profile's day boundary on screen.
    let timer: ReturnType<typeof setTimeout>;
    function tick() {
      setNow(Date.now());
      if (
        me?.today &&
        (!reads.today.fresh() || (data && !currentDay(data))) &&
        !reads.today.loading
      )
        void refresh();
      timer = setTimeout(tick, 30_000 - (Date.now() % 30_000));
    }
    timer = setTimeout(tick, 30_000 - (Date.now() % 30_000));
    return () => clearTimeout(timer);
  }, [active, page, me, data, reads, refresh]);

  async function mark(id: string) {
    if (pendingMarks.current.has(id)) return;
    pendingMarks.current.add(id);
    setMarking((ids) => [...ids, id]);
    const version = ++inboxVersion.current;
    reads.inbox.invalidate();
    try {
      const next = await request<Inbox>(link, '/inbox', 'POST', {
        action: 'read',
        id,
      });
      // Concurrent acknowledgements may finish out of order on HTTPS.
      // If responses overlapped, read back the authoritative list once.
      if (pendingMarks.current.size === 1 && inboxVersion.current === version) {
        reads.inbox.save(next);
        setInbox(next);
      }
      inboxVersion.current++;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) expired();
      else onError('Could not mark as read', (e as Error).message);
    } finally {
      pendingMarks.current.delete(id);
      setMarking((ids) => ids.filter((item) => item !== id));
      if (
        !pendingMarks.current.size &&
        !reads.inbox.fresh() &&
        AppState.currentState === 'active'
      )
        syncInbox(true);
    }
  }
  async function disconnect() {
    try {
      await request(link, '/me', 'DELETE');
    } catch (e) {
      // A revoked credential no longer needs a server-side deletion.
      if (!(e instanceof ApiError && e.status === 401)) return false;
    }
    await forget();
    return true;
  }
  function ask(text: string) {
    edit((prev) => (prev.trim() ? prev + '\n\n' + text : text));
    setFocusDraft(true);
    setPage('chat');
  }
  function select(next: Page) {
    setFocusDraft(false);
    if (next === 'device' && page !== 'device') returnTo.current = page;
    if (page !== next) setPage(next);
    else if (next !== 'chat' && !loading) void refresh(true);
  }
  return {
    me: profile,
    verified: !!me,
    saved: !me ? saved?.agenda : undefined,
    now: Date.now(),
    activity,
    retained,
    connectionGeneration,
    cache,
    timings,
    page,
    data,
    inbox,
    error,
    loading,
    draft,
    focusDraft,
    edit,
    session,
    attachments,
    expired,
    remember,
    switchChat,
    syncInbox,
    agendaChanged,
    history,
    marking,
    closeDevice: () => setPage(returnTo.current),
    refresh,
    mark,
    disconnect,
    ask,
    select,
  };
}
