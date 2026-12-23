import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { ApiError, request } from './api';
import { type Agenda, type Inbox, type Me, type Link, sessionKey } from './protocol';
import { useAttachments } from './useAttachments';
import type { DraftFile } from './attachments';
import { disconnect as closeTransport } from './connection';
import { ChatCache } from './chat-cache';
import { Timings } from './timings';
import { updatePreview } from './preview';

export type RemoteOptions = {
  link: Link;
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
  { link, forget, profileChanged }: RemoteOptions,
  onError: (title: string, message: string) => void,
) {
  const [me, setMe] = useState<Me>();
  const [cache] = useState(() => new ChatCache());
  const [timings] = useState(() => new Timings());
  const identity = useRef<Me | undefined>(undefined);
  const [active, setActive] = useState(AppState.currentState !== 'background');
  const [page, setPage] = useState<Page>('today');
  const [data, setData] = useState<Agenda>();
  const [inbox, setInbox] = useState<Inbox>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState<'auto' | 'pull'>();
  const [draft, edit] = useState('');
  const [session, setSession] = useState<string | null>(null);
  const attachments = useAttachments();
  const drafts = useRef(new Map<string, { text: string; files: DraftFile[] }>());
  const generation = useRef(0);
  const lastInbox = useRef(0);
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
  const remember = useCallback(
    (id: string) => {
      if (!me) return;
      setSession(id);
      void SecureStore.setItemAsync(sessionKey(me), id).catch(() => {});
    },
    [me],
  );
  const switchChat = (id: string | null) => {
    if (session) {
      if (draft || attachments.files.length)
        drafts.current.set(session, { text: draft, files: attachments.files });
      else drafts.current.delete(session);
    }
    setSession(id);
    const saved = id ? drafts.current.get(id) : undefined;
    edit(saved?.text ?? '');
    attachments.replace(saved?.files ?? []);
    setPage('chat');
  };
  const syncInbox = useCallback(async () => {
    if (!me?.inbox) return;
    const n = ++lastInbox.current;
    try {
      const result = await request<Inbox & { profile_id?: string }>(link, '/inbox');
      if (result.profile_id !== me.profile_id) return profileChanged();
      if (n === lastInbox.current) setInbox(result);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) expired();
    }
  }, [link, me, expired, profileChanged]);

  const refresh = useCallback(
    async (pulled = false) => {
      if (page === 'chat') {
        setLoading(undefined);
        return;
      }
      const n = ++generation.current;
      const known = identity.current;
      const started = performance.now();
      setLoading(pulled ? 'pull' : 'auto');
      setError('');
      try {
        if (!known || page === 'today') {
          const num = ++lastInbox.current;
          const initial = await request<Bootstrap>(link, '/bootstrap');
          if (n !== generation.current) return;
          const info = initial.me;
          if (known && sessionKey(info) !== sessionKey(known)) return profileChanged();
          if (!known) {
            const last = await SecureStore.getItemAsync(sessionKey(info)).catch(() => null);
            if (n !== generation.current) return;
            setSession(last && /^[a-f0-9]{32}$/.test(last) ? last : null);
            identity.current = info;
            setMe(info);
            if (!info.today) setPage('chat');
          }
          void updatePreview(link, info, initial.today);
          if (initial.today) setData(initial.today);
          if (!info.today || initial.today)
            timings.record(known ? 'Today' : 'Startup', started);
          if (initial.inbox && num === lastInbox.current) setInbox(initial.inbox);
          if (initial.unavailable.length)
            setError('Could not refresh ' + initial.unavailable.join(', ') + '.');
        } else if (page === 'inbox') {
          const num = ++lastInbox.current;
          const list = await request<Inbox & { profile_id?: string }>(link, '/inbox');
          if (n !== generation.current) return;
          if (list.profile_id !== known.profile_id) return profileChanged();
          if (num === lastInbox.current) {
            setInbox(list);
            timings.record('Inbox', started);
          }
        } else {
          const info = await request<Me>(link, '/me');
          if (n === generation.current && sessionKey(info) !== sessionKey(known))
            return profileChanged();
        }
      } catch (e) {
        if (n !== generation.current) return;
        if (e instanceof ApiError && e.status === 401) expired();
        else setError((e as Error).message);
      } finally {
        if (n === generation.current) setLoading(undefined);
      }
    },
    [link, page, expired, profileChanged, timings],
  );
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'inactive') setActive(state === 'active');
    });
    return () => sub.remove();
  }, []);
  useEffect(() => {
    // Do not keep the radio awake or retain a chat lease in the background.
    return () => closeTransport(link);
  }, [link, active]);
  useEffect(() => {
    if (active) void refresh();
    return () => {
      generation.current++;
    };
  }, [refresh, active]);
  useEffect(() => {
    if (!active || !me?.inbox || page === 'chat') return;
    const timer = setInterval(syncInbox, 30000);
    return () => clearInterval(timer);
  }, [syncInbox, me, active, page]);

  async function mark(id: string) {
    const n = ++lastInbox.current;
    try {
      const next = await request<Inbox>(link, '/inbox', 'POST', {
        action: 'read',
        id,
      });
      if (n === lastInbox.current) setInbox(next);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) expired();
      else onError('Could not mark as read', (e as Error).message);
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
    setPage('chat');
  }
  function select(next: Page) {
    if (page !== next) setPage(next);
    else if (next !== 'chat' && !loading) void refresh(true);
  }
  return {
    me,
    active,
    cache,
    timings,
    page,
    data,
    inbox,
    error,
    loading,
    draft,
    edit,
    session,
    attachments,
    expired,
    remember,
    switchChat,
    syncInbox,
    refresh,
    mark,
    disconnect,
    ask,
    select,
  };
}
