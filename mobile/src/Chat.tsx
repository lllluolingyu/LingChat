import React, {
  useCallback,
  useDeferredValue,
  useEffect,
  useRef,
  useReducer,
  useState,
} from 'react';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Platform,
  ScrollView,
  Text,
  TextInput,
  View,
  Pressable,
  KeyboardAvoidingView,
} from 'react-native';
import {
  ArrowDown,
  Paperclip,
  X,
  ArrowUp,
  Square,
  History,
  Plus,
  ChevronDown,
  Copy,
  ShieldCheck,
  RefreshCw,
} from 'lucide-react-native';
import { Action, Button, Mark, S, color } from './ui';
import { AttachmentTray } from './AttachmentTray';
import { MessageRow } from './MessageRow';
import { AttachmentError, maxFiles, uploadFrame } from './attachments';
import { readFile, type Attachments } from './useAttachments';
import { MarkdownReply } from './MarkdownReply';
import { StatusCard } from './StatusCard';
import { ApiError, request } from './api';
import type { ChatSocket } from './encrypted';
import { connection, disconnect } from './connection';
import type { ChatCache } from './chat-cache';
import type { Timings } from './timings';
import {
  empty,
  commandHints,
  runsOnSelection,
  type CommandHint,
  reduce,
  socketOptions,
  channelTarget,
  serverLabel,
  type Frame,
  type Link,
  type Approval,
  type Session,
} from './protocol';

type Props = {
  cache: ChatCache;
  timings: Timings;
  link: Link;
  session: string | null;
  remember: (id: string) => void;
  change: (id: string | null) => void;
  showHistory: () => void;
  profile: string;
  profileId?: string;
  profileChanged: () => void;
  showDevice: () => void;
  draft: string;
  attachments: Attachments;
  edit: (text: string) => void;
  expired: () => void;
  syncInbox: () => void;
};
type Status = 'connecting' | 'online' | 'offline' | 'busy';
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

export function Chat({
  cache,
  timings,
  link,
  session,
  remember,
  change,
  showHistory,
  profile,
  profileId,
  profileChanged,
  showDevice,
  draft,
  attachments,
  edit,
  expired,
  syncInbox,
}: Props) {
  const [chat, dispatch] = useReducer(reduce, session, (id) => ({
    ...empty,
    rows: cache.get(id)?.visible ?? [],
  }));
  const partial = useDeferredValue(chat.partial);
  const [state, setState] = useState<Status>('connecting');
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  const [forking, setForking] = useState(false);
  const [canForkBusy, setCanForkBusy] = useState(false);
  const [showSources, setShowSources] = useState(false);
  const [uploading, setUploading] = useState(false);
  const pendingUpload = useRef<(() => void) | null>(null);
  const { files, picking } = attachments;
  const navigate = useRef(change);
  useEffect(() => {
    navigate.current = change;
  }, [change]);
  const [notice, setNotice] = useState('');
  const [commands, setCommands] = useState<CommandHint[]>([]);
  const [title, setTitle] = useState('');
  const socket = useRef<ChatSocket | null>(null);
  const current = useRef(session);
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const bottom = useRef(true);
  const [showJump, setShowJump] = useState(false);
  function followLatest() {
    if (bottom.current) scroll.current?.scrollToEnd({ animated: false });
  }

  const sending = useRef(false);
  useEffect(() => {
    let stopped = false;
    let reconnect: ReturnType<typeof setTimeout>;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    function connect() {
      if (stopped) return;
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
        let f: Frame & { title?: string };
        try {
          f = JSON.parse(event.data);
        } catch {
          return;
        }
        if (f.type === 'upload_accepted') {
          pendingUpload.current?.();
          pendingUpload.current = null;
          setUploading(false);
          return;
        }
        if (f.type === 'session_busy') {
          busy = true;
          clearTimeout(timer);
          setCanForkBusy(f.can_fork !== false);
          setState('busy');
          return;
        }
        if (f.type === 'hello' && f.session) {
          clearTimeout(timer);
          if (f.profile_id !== profileId) {
            stopped = true;
            ws.close();
            profileChanged();
            return;
          }
          try {
            f = cache.merge(f);
          } catch {
            ws.close();
            return;
          }
          if (!f.session) return;
          timings.record(cursor && f.history?.offset ? 'Chat sync' : 'Chat', started);
          failures = 0;
          setCommands(f.commands ?? []);
          current.current = f.session;
          remember(f.session);
          setTitle(f.title || 'New chat');
          setState('online');
          sending.current = !!f.running;
        } else if (f.type === 'turn_end') {
          pendingUpload.current = null;
          setUploading(false);
          sending.current = false;
          syncInbox();
        } else if (f.type === 'turn_busy') {
          setNotice('Another turn started. Check the conversation before sending again.');
          ws.close();
          return;
        } else if (f.type === 'home_inbox') {
          syncInbox();
          return;
        }
        dispatch(f);
      };
      ws.onerror = () => {
        ws.close();
      };
      ws.onclose = async (e) => {
        clearTimeout(timer);
        if (stopped || busy || ws !== socket.current) return;
        if (pendingUpload.current) {
          pendingUpload.current = null;
          setUploading(false);
          setNotice('Upload interrupted. Check the conversation before sending again.');
        }
        setState('offline');
        if (e.code === 4401) {
          expired();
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
    connect();
    return () => {
      stopped = true;
      clearTimeout(reconnect);
      clearTimeout(timer);
      socket.current?.close();
      socket.current = null;
    };
  }, [cache, timings, link, attempt, remember, expired, syncInbox, profileId, profileChanged]);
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
  const ready = state === 'online';
  useEffect(() => {
    if (ready && !chat.running) cache.display(current.current, chat.rows);
  }, [cache, ready, chat.rows, chat.running]);
  const canAttach = !uploading && !picking && !forking && files.length < maxFiles;
  const canSubmit =
    ready && !picking && !uploading && !forking && (!!draft.trim() || !!files.length);
  const hints =
    ready && !chat.running && !files.length && !picking && !forking
      ? commandHints(commands, draft)
      : [];
  const runOnEnter = hints[0] && runsOnSelection(hints[0]);
  function send(data: object) {
    if (!ready || socket.current?.readyState !== WebSocket.OPEN) return false;
    try {
      if (socket.current.sendFrame) socket.current.sendFrame(data);
      else socket.current.send(JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  }
  function submitted(text: string) {
    setShowSources(false);
    const checking =
      /^\/status(?:@[^\s]+)?(?:\s|$)/i.test(text) &&
      commands.some((c) => c.name === '/status' && c.kind === 'session');
    if (checking) Keyboard.dismiss();
    else {
      bottom.current = true;
      setShowJump(false);
    }
    edit('');
    setNotice('');
    dispatch({
      type: 'sent',
      text,
      command: checking ? '/status' : undefined,
      attachments: files,
    });
    if (files.length) attachments.replace([]);
  }
  async function submit(text: string) {
    const ws = socket.current;
    if (!canSubmit || !ws || sending.current) return;
    if (!files.length) {
      if (!text || !send({ type: 'user', text })) return;
      sending.current = true;
      submitted(text);
      return;
    }
    if (
      commands.some(
        (c) => c.kind === 'session' && c.name === text.split(/[@\s]/)[0].toLowerCase(),
      )
    ) {
      Alert.alert('Send this command without attachments.');
      return;
    }
    sending.current = true;
    setShowSources(false);
    setUploading(true);
    const accept = () => submitted(text);
    pendingUpload.current = accept;
    try {
      const frame = await uploadFrame(text, files, readFile);
      if (ws !== socket.current || pendingUpload.current !== accept) return;
      if (!send(frame)) throw Error();
    } catch (error) {
      if (pendingUpload.current !== accept) return;
      pendingUpload.current = null;
      sending.current = false;
      setUploading(false);
      Alert.alert(
        'Could not send',
        error instanceof AttachmentError
          ? error.message
          : 'Check the connection and try again.',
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
      if (!current.current || !ws || forking || (seq !== undefined && sending.current)) return;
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
          Alert.alert(
            'Could not fork chat',
            err instanceof ApiError && err.status === 409
              ? 'Wait for the active turn to finish or reopen the conversation.'
              : 'Check the connection and try again.',
          );
      } finally {
        setForking(false);
      }
    },
    [link, forking],
  );
  return (
    <KeyboardAvoidingView
      style={S.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={[S.spread, { paddingHorizontal: 14, minHeight: 56 }]}>
        <Action label="Chat history" icon={History} onPress={showHistory} />
        <Pressable
          onPress={showDevice}
          accessibilityRole="button"
          accessibilityHint="Open device settings"
          style={[S.flex, { alignItems: 'center', justifyContent: 'center', minHeight: 44 }]}
        >
          <Text numberOfLines={1} style={[S.body, { fontWeight: '600' }]}>
            {state === 'online'
              ? title
              : (
                  {
                    busy: 'Open elsewhere',
                    connecting: 'Connecting…',
                    offline: 'Reconnecting…',
                  } as const
                )[state]}
          </Text>
          <View style={[S.row, { gap: 4 }]}>
            <Text numberOfLines={1} style={{ color: color.muted, fontSize: 13, flexShrink: 1 }}>
              {profile}
            </Text>
            <ChevronDown color={color.muted} size={13} />
          </View>
        </Pressable>
        <Action label="New chat" icon={Plus} onPress={() => change(null)} />
      </View>
      <View style={S.flex}>
        <ScrollView
          ref={scroll}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          contentContainerStyle={[S.content, { gap: 13, paddingTop: 16 }]}
          onScroll={({ nativeEvent: e }) => {
            const nearBottom =
              e.contentSize.height - e.layoutMeasurement.height - e.contentOffset.y < 90;
            if (nearBottom !== bottom.current) {
              bottom.current = nearBottom;
              setShowJump(!nearBottom);
            }
          }}
          scrollEventThrottle={100}
          onLayout={followLatest}
          onContentSizeChange={followLatest}
        >
          {state === 'busy' ? (
            <>
              <Text style={S.h2}>This chat is in use</Text>
              <Text style={S.body}>
                {canForkBusy
                  ? 'Close the other viewer to continue here, or copy its saved messages into a separate chat. The workspace stays shared.'
                  : 'Close the other viewer to continue here.'}
              </Text>
              <Button label="Try again" icon={RefreshCw} onPress={retry} />
              {canForkBusy && (
                <Button
                  label="Continue in a copy"
                  busy={forking}
                  subtle
                  icon={Copy}
                  onPress={() => fork()}
                />
              )}
            </>
          ) : (
            <>
              {!chat.rows.length && ready && (
                <>
                  <View style={S.spacer} />
                  <Mark size={36} />
                  <Text style={S.h2}>What’s on your mind?</Text>
                  <Text style={S.muted}>
                    Your conversation runs on your computer.{'\n'}
                    {serverLabel(link.origin)}
                  </Text>
                  <View style={S.spacer} />
                </>
              )}
              {chat.rows.map((m, i) => (
                <MessageRow
                  key={i}
                  row={m}
                  fork={fork}
                  enabled={ready && !chat.running && !forking && !uploading && !picking}
                />
              ))}
              {!!chat.partial && !!partial && <MarkdownReply text={partial} />}
              {chat.running && !chat.checkingStatus && ready && !chat.approvals.length && (
                <View style={S.row}>
                  <ActivityIndicator size="small" color={color.clay} />
                  <Text style={S.muted}>
                    {chat.tool ||
                      (chat.rows.at(-1)?.text === '/compact'
                        ? 'Compacting context…'
                        : 'Working…')}
                  </Text>
                </View>
              )}
              {ready &&
                chat.approvals.map((a) => (
                  <View key={a.id} style={S.panel}>
                    <View style={S.row}>
                      <ShieldCheck color={color.clay} size={20} />
                      <Text style={S.label}>REVIEW REQUEST</Text>
                    </View>
                    <Text selectable style={S.body}>
                      {a.command}
                    </Text>
                    {a.runner && <Text style={S.muted}>Runner · {a.runner}</Text>}
                    <Button label="Allow once" onPress={() => decide(a, true)} />
                    <Button label="Deny" subtle onPress={() => decide(a, false)} />
                  </View>
                ))}
              {state === 'connecting' && !chat.rows.length && (
                <ActivityIndicator color={color.clay} />
              )}
              {state === 'offline' && (
                <Button label="Retry now" icon={RefreshCw} subtle onPress={retry} />
              )}
              {!!notice && <Text style={S.alert}>{notice}</Text>}
            </>
          )}
        </ScrollView>
        {showJump && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Scroll to latest"
            onPress={() => scroll.current?.scrollToEnd({ animated: true })}
            style={({ pressed }) => ({
              position: 'absolute',
              bottom: 12,
              alignSelf: 'center',
              width: 44,
              height: 44,
              borderRadius: 22,
              borderWidth: 1,
              borderColor: color.line,
              backgroundColor: pressed ? color.tint : color.panel,
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: '0 2px 10px rgba(40, 32, 20, 0.12)',
            })}
          >
            <ArrowDown color={color.ink} size={19} />
          </Pressable>
        )}
      </View>
      {hints.map((command) => (
        <Pressable
          key={command.name}
          accessibilityRole="button"
          accessibilityLabel={command.name + '. ' + command.description}
          accessibilityHint={runsOnSelection(command) ? 'Run command' : 'Insert command'}
          onPress={() => {
            if (runsOnSelection(command)) submit(command.name);
            else edit(command.name + ' ');
          }}
          style={({ pressed }) => [
            S.row,
            {
              marginHorizontal: 18,
              minHeight: 44,
              opacity: pressed ? 0.55 : 1,
            },
          ]}
        >
          <Text style={[S.body, { color: color.clay, fontWeight: '600' }]}>{command.name}</Text>
          <Text numberOfLines={1} style={[S.muted, S.flex]}>
            {command.description}
          </Text>
          {runsOnSelection(command) && <Text style={S.muted}>Run ↵</Text>}
        </Pressable>
      ))}
      {state !== 'busy' && (
        <AttachmentTray
          attachments={attachments}
          uploading={uploading}
          open={showSources && canAttach}
          select={(source) => {
            setShowSources(false);
            void attachments.pick(source);
          }}
        />
      )}
      {state !== 'busy' && (
        <View
          style={[
            S.row,
            {
              marginHorizontal: 16,
              marginBottom: 10,
              backgroundColor: color.panel,
              borderColor: color.line,
              borderWidth: 1,
              borderRadius: 23,
              padding: 5,
              gap: 4,
            },
          ]}
        >
          <Action
            label={showSources ? 'Close attachments' : 'Attach a photo or file'}
            icon={showSources ? X : Paperclip}
            disabled={!canAttach}
            onPress={() => {
              Keyboard.dismiss();
              setShowSources(!showSources);
            }}
          />
          <TextInput
            editable={!uploading}
            onFocus={() => setShowSources(false)}
            multiline
            maxLength={30000}
            value={draft}
            onChangeText={edit}
            submitBehavior={runOnEnter ? 'submit' : 'newline'}
            onSubmitEditing={({ nativeEvent }) => {
              if (runOnEnter && nativeEvent.text === draft) submit(hints[0].name);
            }}
            placeholder="Message LingChat…"
            placeholderTextColor={color.muted}
            accessibilityLabel="Message"
            style={[S.body, { flex: 1, minHeight: 44, maxHeight: 140, paddingVertical: 10 }]}
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={chat.running ? 'Stop response' : 'Send message'}
            disabled={chat.running ? !ready : !canSubmit}
            onPress={chat.running ? () => send({ type: 'stop' }) : () => submit(draft.trim())}
            style={[
              S.icon,
              {
                borderRadius: 22,
                backgroundColor: color.clay,
                opacity: (chat.running ? ready : canSubmit) ? 1 : 0.4,
              },
            ]}
          >
            {chat.running ? (
              <Square size={16} color={color.panel} fill={color.panel} />
            ) : (
              <ArrowUp size={22} color={color.panel} />
            )}
          </Pressable>
        </View>
      )}
      {chat.status && (
        <StatusCard reply={chat.status} close={() => dispatch({ type: 'dismiss_status' })} />
      )}
    </KeyboardAvoidingView>
  );
}
