import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { ApiError, request } from './api';
import type { Session } from './protocol';
import type { ChatSessionOptions } from './useChatSession';

type History = {
  enabled: boolean;
  sessions: Session[];
  profile_id?: string;
};

type Options = Pick<ChatSessionOptions, 'link' | 'profileId' | 'profileChanged' | 'expired'>;

// Scoped to the open Chat. History can refresh independently of the active turn.
export function useChatHistory({ link, profileId, profileChanged, expired }: Options) {
  const [visible, setVisible] = useState(false);
  const [list, setList] = useState<History>();
  const [error, setError] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [revision, reload] = useReducer((n: number) => n + 1, 0);
  const pending = useRef<Promise<History> | null>(null);

  useEffect(() => {
    if (!visible) {
      setRefreshing(false);
      setError('');
      return;
    }
    let active = true;
    // Cancelling a multiplexed request would also close the chat. Ignore a
    // late result when hidden and reuse an in-flight read on a quick reopen.
    pending.current ??= request<History>(link, '/sessions').finally(() => {
      pending.current = null;
    });
    pending.current.then(
      (result) => {
        if (!active) return;
        setRefreshing(false);
        if (result.profile_id !== profileId) return profileChanged();
        setList(result);
      },
      (err) => {
        if (!active) return;
        setRefreshing(false);
        if (err instanceof ApiError && err.status === 401) return expired();
        setError(err instanceof Error ? err.message : 'Could not load chats.');
      },
    );
    return () => {
      active = false;
    };
  }, [visible, revision, link, profileId, profileChanged, expired]);

  // Only an explicit pull should displace cached rows with a spinner.
  const refresh = useCallback(() => {
    setRefreshing(true);
    setError('');
    reload();
  }, []);
  return useMemo(
    () => ({ visible, setVisible, list, refreshing, error, refresh }),
    [visible, list, refreshing, error, refresh],
  );
}
