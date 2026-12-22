import React, { useDeferredValue, useEffect, useRef, useReducer, useState } from 'react';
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
import { MarkdownReply } from './MarkdownReply';
import { StatusCard } from './StatusCard';
import { ApiError, request } from './api';
import { encryptedSocket, type ChatSocket } from './encrypted';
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

function openSocket(link: Link, session: string | null): ChatSocket {
  if (channelTarget(link.origin))
    return encryptedSocket(link, { method: 'WS', path: '/ws', session });
  const { url, headers } = socketOptions(link, session);
  return new (WebSocket as unknown as NativeSocket)(url, [], { headers });
}

export function Chat({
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
  edit,
  expired,
  syncInbox,
}: Props) {
  const [chat, dispatch] = useReducer(reduce, empty);
  const partial = useDeferredValue(chat.partial);
  const [state, setState] = useState<Status>('connecting');
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  const [forking, setForking] = useState(false);
  const [notice, setNotice] = useState('');
  const [commands, setCommands] = useState<CommandHint[]>([]);
  const [title, setTitle] = useState('');
  const socket = useRef<ChatSocket | null>(null);
  const current = useRef(session);
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const bottom = useRef(true);
  const [showJump, setShowJump] = useState(false);

  const sending = useRef(false);
  useEffect(() => {
    let stopped = false;
    let reconnect: ReturnType<typeof setTimeout>;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout>;
    function connect() {
      if (stopped) return;
      setState('connecting');
      const ws = openSocket(link, current.current);
      socket.current = ws;
      let busy = false;
      timer = setTimeout(() => ws.close(), 20000);
      ws.onmessage = (event) => {
        if (stopped || ws !== socket.current) return;
        let f: Frame & { title?: string };
        try {
          f = JSON.parse(event.data);
        } catch {
          return;
        }
        if (f.type === 'session_busy') {
          busy = true;
          clearTimeout(timer);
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
          failures = 0;
          setCommands(f.commands ?? []);
          current.current = f.session;
          remember(f.session);
          setTitle(f.title || 'New chat');
          setState('online');
          sending.current = !!f.running;
        } else if (f.type === 'turn_end') {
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
        setState('offline');
        if (e.code === 4401) {
          expired();
          return;
        }
        // Some native stacks hide the HTTP status of a refused upgrade.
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
  }, [link, attempt, remember, expired, syncInbox, profileId, profileChanged]);
  const ready = state === 'online';
  const hints = ready && !chat.running ? commandHints(commands, draft) : [];
  const runOnEnter = hints[0] && runsOnSelection(hints[0]);
  function send(data: object) {
    if (!ready || socket.current?.readyState !== WebSocket.OPEN) return false;
    try {
      socket.current.send(JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  }
  function submit(text: string) {
    if (!text || sending.current || !send({ type: 'user', text })) return;
    sending.current = true;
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
    dispatch({ type: 'sent', text, command: checking ? '/status' : undefined });
  }
  function decide(prompt: Approval, approved: boolean) {
    if (send({ type: 'confirm_response', id: prompt.id, scope: 'once', approved }))
      dispatch({ type: 'answered', id: prompt.id });
  }
  async function fork() {
    if (!current.current) return;
    setForking(true);
    try {
      const copy = await request<Session>(
        link,
        '/sessions/' + current.current + '/fork',
        'POST',
      );
      change(copy.id);
    } catch (err) {
      Alert.alert('Cannot copy yet', 'Wait for the active turn to finish, then try again.');
    } finally {
      setForking(false);
    }
  }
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
          onContentSizeChange={() => {
            if (bottom.current) scroll.current?.scrollToEnd({ animated: false });
          }}
        >
          {state === 'busy' ? (
            <>
              <Text style={S.h2}>This chat is in use</Text>
              <Text style={S.body}>
                Close the other viewer to continue here, or copy its saved messages into a
                separate chat. The workspace stays shared.
              </Text>
              <Button label="Try again" icon={RefreshCw} onPress={retry} />
              <Button
                label="Continue in a copy"
                busy={forking}
                subtle
                icon={Copy}
                onPress={fork}
              />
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
              {chat.rows.map((m, i) =>
                m.role === 'user' ? (
                  <View
                    key={i}
                    style={{
                      maxWidth: '91%',
                      backgroundColor: '#EEE9E0',
                      borderRadius: 17,
                      borderBottomRightRadius: 4,
                      padding: 13,
                      alignSelf: 'flex-end',
                    }}
                  >
                    <Text selectable style={S.body}>
                      {m.text}
                    </Text>
                  </View>
                ) : m.role === 'note' ? (
                  <Text key={i} selectable style={S.muted}>
                    {m.text}
                  </Text>
                ) : (
                  <MarkdownReply key={i} text={m.text} />
                ),
              )}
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
              paddingLeft: 15,
            },
          ]}
        >
          <TextInput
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
            disabled={!ready || (!chat.running && !draft.trim())}
            onPress={chat.running ? () => send({ type: 'stop' }) : () => submit(draft.trim())}
            style={[
              S.icon,
              {
                borderRadius: 22,
                backgroundColor: color.clay,
                opacity: ready && (chat.running || draft.trim()) ? 1 : 0.4,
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
