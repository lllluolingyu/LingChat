import { useCallback, useEffect, useRef, useReducer, useState } from 'react';
import { randomUUID } from 'expo-crypto';
import { AttachmentError, maxFiles, uploadFrame } from './attachments';
import { readFile, type Attachments } from './useAttachments';
import { ApiError, request } from './api';
import type { AppActivity } from './activity';
import type { ChatSocket } from './encrypted';
import { modelRequest, type ModelChange } from './models';
import { canSteer } from './steering';
import { connection, disconnect } from './connection';
import { agendaMutation } from './content';
import type { ChatCache } from './chat-cache';
import type { Timings } from './timings';
import {
  empty,
  commandHints,
  isStatusCommand,
  type CommandHint,
  reduce,
  socketOptions,
  channelTarget,
  type Frame,
  type Row,
  type Link,
  type Approval,
  type Session,
} from './protocol';

export type ChatSessionOptions = {
  activity: AppActivity;
  cache: ChatCache;
  timings: Timings;
  link: Link;
  session: string | null;
  remember: (id: string) => void;
  change: (id: string | null) => void;
  profileId?: string;
  profileChanged: () => void;
  draft: string;
  attachments: Attachments;
  edit: (text: string) => void;
  expired: () => void;
  syncInbox: (changed?: boolean) => void;
  agendaChanged: () => void;
  verified: boolean;
  noteSession: (id: string, title?: string) => void;
};
type Status = 'connecting' | 'online' | 'offline' | 'busy' | 'setup';
type NativeSocket = new (
  url: string,
  protocols: string[],
  options: { headers: Record<string, string> },
) => WebSocket;

function openSocket(link: Link, session: string | null, cursor?: string): ChatSocket {
  if (channelTarget(link.origin)) return connection(link).chat(session, cursor);
  const { url, headers } = socketOptions(link, session);
  return new (WebSocket as unknown as NativeSocket)(url, [], { headers });
}

export function useChatSession(
  {
    activity,
    cache,
    timings,
    link,
    session,
    remember,
    change,
    profileId,
    profileChanged,
    draft,
    attachments,
    edit,
    expired,
    syncInbox,
    agendaChanged,
    verified,
    noteSession,
  }: ChatSessionOptions,
  {
    onSubmitted,
    onError,
  }: {
    onSubmitted: (checkingStatus: boolean) => void;
    onError: (title: string, message?: string) => void;
  },
) {
  const [chat, dispatch] = useReducer(reduce, session, (id) => ({
    ...empty,
    rows: cache.get(id)?.visible ?? [],
  }));
  const [state, setState] = useState<Status>('connecting');
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  const [forking, setForking] = useState(false);
  const [canForkBusy, setCanForkBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [steering, setSteering] = useState(() => cache.steering.get(session));
  const pendingUpload = useRef<string | null>(null);
  const { files, picking } = attachments;
  const composer = useRef({ attachments, draft });
  composer.current = { attachments, draft };
  const navigate = useRef(change);
  useEffect(() => {
    navigate.current = change;
  }, [change]);
  const [notice, setNotice] = useState('');
  const measurement = useRef<{ id: string; start: number; received?: boolean } | null>(null);
  const [commands, setCommands] = useState<CommandHint[]>([]);
  const [title, setTitle] = useState('');
  const socket = useRef<ChatSocket | null>(null);
  const current = useRef(session);
  const sending = useRef(false);
  // Synchronously fence double taps and submissions before React repaints.
  const pendingModel = useRef<ChatSocket | null>(null);
  const [opened] = useState(() => performance.now());
  useEffect(() => {
    if (cache.get(current.current)?.visible.length) timings.record('Cached chat', opened);
  }, [cache, timings, opened]);
  useEffect(() => {
    if (!verified) return;
    let stopped = false;
    const visit = activity.snapshot().generation;
    let waiting = false;
    let reconnect: ReturnType<typeof setTimeout>;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    function unconfirmed() {
      const id = cache.outstanding(current.current)?.delivery?.id;
      if (id) dispatch({ type: 'delivery', client_id: id, state: 'unconfirmed' });
    }
    function settle(pending: Row | undefined, accepted: boolean) {
      const id = pending?.delivery?.id;
      if (!id || !pending) return;
      const sample = measurement.current;
      if (accepted && sample?.id === id && !sample.received) {
        timings.record('Receipt', sample.start);
        sample.received = true;
      }
      pendingUpload.current = null;
      setUploading(false);
      if (accepted && current.current && !/^\/(status|compact)(?:\s|$)/i.test(pending.text)) {
        noteSession(current.current);
      }
      // Keep files and caption until Home accepts this specific upload.
      const { attachments, draft } = composer.current;
      if (accepted && cache.matchesSelection(attachments.files, id)) {
        attachments.replace([]);
        if (draft.trim() === pending.text) edit('');
      }
    }
    function connect() {
      if (stopped || visit !== activity.snapshot().generation) return;
      if (!activity.snapshot().foreground) {
        waiting = true;
        return;
      }
      waiting = false;
      setState('connecting');
      const started = performance.now();
      const cursor = cache.get(current.current)?.cursor;
      const ws = openSocket(link, current.current, cursor);
      socket.current = ws;
      let busy = false;
      timer = setTimeout(() => {
        if (channelTarget(link.origin)) disconnect(link);
        else ws.close();
      }, 20000);
      ws.onmessage = (event) => {
        if (stopped || ws !== socket.current) return;
        let f: Frame;
        try {
          f = JSON.parse(event.data);
        } catch {
          return;
        }
        if (f.type === 'upload_accepted' && pendingUpload.current) {
          f = { type: 'delivery', state: 'sent', client_id: pendingUpload.current };
        }
        if (f.type === 'delivery' && (f.state === 'sent' || f.state === 'failed')) {
          settle(cache.settle(current.current, f.client_id), f.state === 'sent');
        }
        const sample = measurement.current;
        if (sample?.received && ['text', 'tool_call', 'final'].includes(f.type)) {
          timings.record('First response', sample.start);
          measurement.current = null;
        }
        if (f.type === 'session_busy') {
          busy = true;
          clearTimeout(timer);
          setCanForkBusy(f.can_fork !== false);
          setState('busy');
          return;
        }
        if (agendaMutation(f)) agendaChanged();
        if ((f.type === 'hello' || f.type === 'model_setup') && f.session) {
          clearTimeout(timer);
          if (f.profile_id !== profileId) {
            stopped = true;
            ws.close();
            profileChanged();
            return;
          }
          if (f.type === 'model_setup') {
            pendingModel.current = null;
            setState('setup');
            dispatch(f);
            return;
          }
          try {
            const { frame, accepted } = cache.resume(f);
            f = frame;
            settle(accepted, true);
          } catch {
            ws.close();
            return;
          }
          if (!f.session) return;
          timings.record(cursor && f.history?.offset ? 'Chat sync' : 'Chat', started);
          failures = 0;
          pendingModel.current = null;
          setCommands(f.commands ?? []);
          current.current = f.session;
          remember(f.session);
          noteSession(f.session, f.title ?? '');
          setTitle(f.title || 'New chat');
          setState('online');
          sending.current = !!f.running;
        } else if (f.type === 'steer_started' || f.type === 'monitor') {
          sending.current = true;
        } else if (f.type === 'model_state') {
          if (pendingModel.current !== ws) return;
          pendingModel.current = null;
        } else if (f.type === 'turn_end') {
          settle(cache.settle(current.current, f.last_client_id), true);
          measurement.current = null;
          unconfirmed();
          pendingUpload.current = null;
          setUploading(false);
          sending.current = false;
        } else if (f.type === 'turn_busy') {
          setNotice('Another turn started. Check the conversation before sending again.');
          ws.close();
          return;
        } else if (f.type === 'home_inbox') {
          syncInbox(true);
          return;
        }
        if (current.current) {
          const update = cache.steering.receive(current.current, f, composer.current.draft);
          if (update) {
            setSteering(update.pending);
            if (update.draft !== undefined) edit(update.draft);
            setNotice(update.notice ?? '');
          }
        }
        dispatch(f);
      };
      ws.onerror = () => {
        ws.close();
      };
      ws.onclose = async (e) => {
        clearTimeout(timer);
        if (stopped || busy || ws !== socket.current) return;
        measurement.current = null;
        unconfirmed();
        pendingUpload.current = null;
        setUploading(false);
        pendingModel.current = null;
        dispatch({ type: 'model_disconnected' });
        setState('offline');
        if (e.code === 4401) {
          expired();
          return;
        }
        if (!activity.snapshot().foreground) {
          waiting = true;
          return;
        }
        // Noise authenticates the close packet. Only native HTTPS needs
        // an extra credential check after an ambiguous transport close.
        if (!channelTarget(link.origin))
          try {
            await request(link, '/me');
          } catch (err) {
            if (stopped) return;
            if (err instanceof ApiError && err.status === 401) {
              expired();
              return;
            }
          }
        if (!stopped) reconnect = setTimeout(connect, Math.min(15000, 1000 * 2 ** failures++));
      };
    }
    const unsubscribe = activity.subscribe(() => {
      if (waiting && activity.snapshot().foreground) connect();
    });
    connect();
    return () => {
      stopped = true;
      unsubscribe();
      clearTimeout(reconnect);
      clearTimeout(timer);
      pendingModel.current = null;
      socket.current?.close();
      socket.current = null;
    };
  }, [
    activity,
    cache,
    timings,
    link,
    attempt,
    remember,
    expired,
    syncInbox,
    agendaChanged,
    verified,
    noteSession,
    profileId,
    profileChanged,
    edit,
  ]);
  useEffect(() => {
    if (!uploading) return;
    // A lost receipt must never trigger an automatic resend or lock the composer.
    const timer = setTimeout(() => {
      if (!pendingUpload.current) return;
      if (channelTarget(link.origin)) disconnect(link);
      else socket.current?.close();
    }, 90_000);
    return () => clearTimeout(timer);
  }, [link, uploading]);
  useEffect(() => {
    if (!chat.switching) return;
    // Resolve a lost acknowledgement with a fresh hello, never by resending
    // a consent decision. Only close this viewer on a multiplexed connection.
    const ws = pendingModel.current;
    const timer = setTimeout(() => {
      if (ws && pendingModel.current === ws && socket.current === ws) ws.close();
    }, 15000);
    return () => clearTimeout(timer);
  }, [chat.switching]);
  const ready = state === 'online';
  useEffect(() => {
    if (!ready || !steering || steering.queued) return;
    // A missing queue receipt calls for a fresh snapshot, never a resend.
    const ws = socket.current;
    const timer = setTimeout(() => {
      if (ws && ws === socket.current) ws.close();
    }, 15000);
    return () => clearTimeout(timer);
  }, [ready, steering]);
  useEffect(() => {
    if (ready) cache.display(current.current, chat.rows);
  }, [cache, ready, chat.rows]);
  const free = !uploading && !picking && !forking && !chat.switching && !steering;
  const steerable = ready && free && !files.length && canSteer(chat, draft);
  const canAttach = free && files.length < maxFiles;
  const canSubmit = ready && free && (!!draft.trim() || !!files.length);
  const idle = ready && free && !chat.running && !chat.approvals.length;
  const hints = idle && !files.length ? commandHints(commands, draft) : [];
  function send(data: object, setup = false) {
    if (
      (!ready && !(setup && state === 'setup')) ||
      socket.current?.readyState !== WebSocket.OPEN
    )
      return false;
    try {
      if (socket.current.sendFrame) socket.current.sendFrame(data);
      else socket.current.send(JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  }
  function steer() {
    const id = current.current;
    if (!id || !steerable || cache.steering.get(id) || !sending.current) return;
    const item = { client_id: randomUUID(), text: draft };
    if (!send({ type: 'steer', turn_id: chat.turnId, ...item })) {
      setNotice('Could not send the instruction. Check the connection and try again.');
      return;
    }
    setNotice('');
    setSteering(cache.steering.submit(id, item));
  }
  function startModel(name?: string) {
    const ws = socket.current;
    if (!ws || state !== 'setup' || pendingModel.current || !chat.setup) return;
    if (name && !chat.setup.choices.some((item) => item.name === name && item.status === 'ready'))
      return;
    pendingModel.current = ws;
    dispatch({ type: 'model_pending' });
    if (
      !send(
        name ? { type: 'select_model', name, confirm_history: true } : { type: 'retry_setup' },
        true,
      )
    ) {
      pendingModel.current = null;
      retry();
    }
  }
  function selectModel(change: ModelChange) {
    const ws = socket.current;
    if (!idle || !ws || !chat.picker || sending.current || pendingModel.current) return;
    const request = modelRequest(chat.picker, change);
    if (!request) return;
    pendingModel.current = ws;
    dispatch({ type: 'model_pending' });
    if (!send(request)) {
      pendingModel.current = null;
      dispatch({
        type: 'model_state',
        picker: chat.picker,
        error: 'Could not send the change. Check the connection and try again.',
      });
    }
  }
  function submitted(text: string, client_id: string) {
    measurement.current = { id: client_id, start: performance.now() };
    const checking = isStatusCommand(commands, text);
    onSubmitted(checking);
    if (!files.length) edit('');
    setNotice('');
    cache.track(
      current.current!,
      client_id,
      { role: 'user', text, attachments: files },
      chat.rows,
    );
    dispatch({
      type: 'sent',
      client_id,
      text,
      command: checking ? '/status' : undefined,
      attachments: files,
    });
  }
  async function submit(text: string) {
    const ws = socket.current;
    if (!canSubmit || !ws || !current.current || sending.current || pendingModel.current) return;
    const client_id = randomUUID();
    if (!files.length) {
      if (!text || !send({ type: 'user', text, client_id })) {
        setNotice('Failed to send. Check the connection and try again.');
        return;
      }
      sending.current = true;
      submitted(text, client_id);
      return;
    }
    if (
      commands.some(
        (c) => c.kind === 'session' && c.name === text.split(/[@\s]/)[0].toLowerCase(),
      )
    ) {
      onError('Send this command without attachments.');
      return;
    }
    sending.current = true;
    setUploading(true);
    pendingUpload.current = client_id;
    try {
      const frame = await uploadFrame(text, files, readFile);
      if (ws !== socket.current || pendingUpload.current !== client_id) return;
      if (!send({ ...frame, client_id })) throw Error();
      submitted(text, client_id);
    } catch (error) {
      if (pendingUpload.current !== client_id) return;
      pendingUpload.current = null;
      sending.current = false;
      setUploading(false);
      onError(
        'Could not send',
        error instanceof AttachmentError ? error.message : 'Check the connection and try again.',
      );
    }
  }
  function decide(prompt: Approval, approved: boolean) {
    if (send({ type: 'confirm_response', id: prompt.id, scope: 'once', approved }))
      dispatch({ type: 'answered', id: prompt.id });
  }
  const fork = useCallback(
    async (seq?: number) => {
      const ws = socket.current;
      if (
        !current.current ||
        !ws ||
        forking ||
        pendingModel.current ||
        (seq !== undefined && sending.current)
      )
        return;
      setForking(true);
      try {
        const copy = await request<Session>(
          link,
          '/sessions/' + current.current + '/fork',
          'POST',
          seq === undefined ? undefined : { through_seq: seq },
        );
        if (socket.current === ws) navigate.current(copy.id);
      } catch (err) {
        if (socket.current === ws)
          onError(
            'Could not fork chat',
            err instanceof ApiError && err.status === 409
              ? 'Wait for the active turn to finish or reopen the conversation.'
              : 'Check the connection and try again.',
          );
      } finally {
        setForking(false);
      }
    },
    [link, forking, onError],
  );

  return {
    chat,
    state,
    retry,
    forking,
    canForkBusy,
    uploading,
    notice,
    title,
    ready,
    canAttach,
    canSubmit,
    steering,
    steer: steerable ? steer : undefined,
    idle,
    startModel,
    selectModel,
    dismissModelError: () => dispatch({ type: 'dismiss_model_error' }),
    hints,
    submit,
    decide,
    fork,
    stop: () => send({ type: 'stop' }),
    dismissStatus: () => dispatch({ type: 'dismiss_status' }),
  };
}
