import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Pressable,
  ScrollView,
  Text,
  View,
  RefreshControl,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import * as SecureStore from 'expo-secure-store';
import {
  ArrowUpRight,
  Bell,
  CalendarDays,
  ChevronRight,
  ChevronDown,
  Circle,
  Inbox as InboxIcon,
  MessageCircle,
  Plus,
  Sun,
  Unplug,
} from 'lucide-react-native';
import { ApiError, clearLink, loadLink, request } from './api';
import {
  type Agenda,
  type Inbox,
  type Me,
  type Link,
  type Session,
  timeline,
  serverLabel,
  sessionKey,
  eventReminder,
} from './protocol';
import { Brand, Button, S, Section, color } from './ui';
import Pair from './Pair';
import { Chat } from './Chat';
import { useAttachments } from './useAttachments';
import type { DraftFile } from './attachments';
import { disconnect as closeTransport } from './connection';
import { ChatCache } from './chat-cache';
import { Timings } from './timings';
import { Connecting, Diagnostics } from './Diagnostics';
import { updatePreview } from './preview';

type Bootstrap = {
  me: Me;
  today?: Agenda;
  inbox?: Inbox;
  unavailable: string[];
};

type Page = 'today' | 'chat' | 'inbox' | 'history' | 'device';
export default function App() {
  const [link, setLink] = useState<Link | null>();
  const [profileVisit, setProfileVisit] = useState(0);
  const profileChanged = useCallback(() => {
    void updatePreview();
    setProfileVisit((v) => v + 1);
  }, []);
  const [problem, setProblem] = useState(false);
  const read = useCallback(() => {
    setProblem(false);
    loadLink()
      .then(setLink)
      .catch(() => setProblem(true));
  }, []);
  useEffect(read, [read]);
  const forget = useCallback(async () => {
    try {
      await clearLink();
      setLink(null);
    } catch {
      Alert.alert('Could not clear saved access', 'Unlock your phone and try again.');
    }
  }, []);
  return (
    <SafeAreaProvider>
      <SafeAreaView style={S.bg}>
        <StatusBar style="dark" />
        {link === undefined ? (
          <View style={[S.content, { justifyContent: 'center', gap: 14 }]}>
            {problem ? (
              <>
                <Text style={S.body}>Cannot read this phone’s saved connection.</Text>
                <Button label="Retry" onPress={read} />
                <Button subtle label="Forget connection" onPress={forget} />
              </>
            ) : (
              <ActivityIndicator color={color.clay} />
            )}
          </View>
        ) : link ? (
          <Remote
            key={profileVisit}
            preview={profileVisit === 0}
            link={link}
            forget={forget}
            profileChanged={profileChanged}
          />
        ) : (
          <Pair paired={setLink} />
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function Remote({
  preview,
  link,
  forget,
  profileChanged,
}: {
  preview: boolean;
  link: Link;
  forget: () => Promise<void>;
  profileChanged: () => void;
}) {
  const [me, setMe] = useState<Me>();
  const [cache] = useState(() => new ChatCache());
  const [timings] = useState(() => new Timings());
  const identity = useRef<Me | undefined>(undefined);
  const [active, setActive] = useState(AppState.currentState !== 'background');
  const [page, setPage] = useState<Page>('today');
  const [data, setData] = useState<Agenda>();
  const [inbox, setInbox] = useState<Inbox>();
  const [sessions, setSessions] = useState<{
    enabled: boolean;
    sessions: Session[];
  }>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState<'auto' | 'pull'>();
  const [draft, edit] = useState('');
  const [visit, setVisit] = useState(0);
  const current = useRef<string | null>(null);
  const attachments = useAttachments();
  const drafts = useRef(new Map<string, { text: string; files: DraftFile[] }>());
  const generation = useRef(0);
  const lastInbox = useRef(0);
  const expiredOnce = useRef(false);
  const expired = useCallback(() => {
    if (expiredOnce.current) return;
    expiredOnce.current = true;
    void forget();
    Alert.alert(
      'Pair again',
      'The server no longer recognizes this phone. Open Devices on your computer.',
    );
  }, [forget]);
  const remember = useCallback(
    (id: string) => {
      if (!me) return;
      current.current = id;
      void SecureStore.setItemAsync(sessionKey(me), id).catch(() => {});
    },
    [me],
  );
  const switchChat = (id: string | null) => {
    if (current.current) {
      if (draft || attachments.files.length)
        drafts.current.set(current.current, { text: draft, files: attachments.files });
      else drafts.current.delete(current.current);
    }
    current.current = id;
    const saved = id ? drafts.current.get(id) : undefined;
    edit(saved?.text ?? '');
    attachments.replace(saved?.files ?? []);
    setVisit((v) => v + 1);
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
            current.current = last && /^[a-f0-9]{32}$/.test(last) ? last : null;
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
        } else if (page === 'history') {
          const list = await request<{
            enabled: boolean;
            sessions: Session[];
            profile_id?: string;
          }>(link, '/sessions');
          if (n !== generation.current) return;
          if (list.profile_id !== known.profile_id) return profileChanged();
          setSessions(list);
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
      else Alert.alert('Could not mark as read', (e as Error).message);
    }
  }
  function disconnect() {
    Alert.alert(
      'Unpair this phone?',
      'Revoke this device on the server and remove its saved access.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unpair',
          style: 'destructive',
          onPress: async () => {
            try {
              await request(link, '/me', 'DELETE');
              await forget();
            } catch (e) {
              if (e instanceof ApiError && e.status === 401) {
                await forget();
                return;
              }
              Alert.alert(
                'Cannot reach the server',
                'If you forget this connection locally, revoke the phone in Devices on your computer.',
                [
                  { text: 'Cancel', style: 'cancel' },
                  {
                    text: 'Forget locally',
                    style: 'destructive',
                    onPress: forget,
                  },
                ],
              );
            }
          },
        },
      ],
    );
  }
  function ask(text: string) {
    edit((prev) => (prev.trim() ? prev + '\n\n' + text : text));
    setPage('chat');
  }
  const nav = [
    ...(me?.today ? [{ id: 'today', label: 'Today', icon: Sun } as const] : []),
    { id: 'chat', label: 'Chat', icon: MessageCircle } as const,
    ...(me?.inbox ? [{ id: 'inbox', label: 'Inbox', icon: InboxIcon } as const] : []),
  ];
  const unread = inbox?.unread ?? 0;
  return (
    <>
      {page !== 'chat' && (
        <View style={S.bar}>
          <Brand />
          <Pressable
            style={[S.row, { flexShrink: 1, minHeight: 44 }]}
            accessibilityRole="button"
            accessibilityLabel="Device settings"
            onPress={() =>
              setPage(page === 'device' ? (me?.today ? 'today' : 'chat') : 'device')
            }
          >
            {me && loading === 'auto' && <ActivityIndicator color={color.clay} />}
            <Text numberOfLines={1} style={[S.muted, { flexShrink: 1 }]}>
              {me?.profile ?? 'Device'}
            </Text>
            <ChevronDown color={color.muted} size={16} />
          </Pressable>
        </View>
      )}
      {page === 'chat' && me ? (
        active ? (
          <Chat
            key={visit}
            cache={cache}
            timings={timings}
            link={link}
            session={current.current}
            remember={remember}
            change={switchChat}
            draft={draft}
            attachments={attachments}
            edit={edit}
            showHistory={() => setPage('history')}
            profile={me.profile}
            profileId={me.profile_id}
            profileChanged={profileChanged}
            showDevice={() => setPage('device')}
            expired={expired}
            syncInbox={syncInbox}
          />
        ) : (
          <View style={S.flex} />
        )
      ) : (
        <ScrollView
          contentContainerStyle={S.content}
          refreshControl={
            <RefreshControl
              refreshing={loading === 'pull'}
              onRefresh={() => {
                if (!loading) void refresh(true);
              }}
              tintColor={color.clay}
            />
          }
        >
          {error ? (
            <View style={S.panel}>
              <Text style={S.alert}>{error}</Text>
              <Button label="Try again" onPress={() => refresh(true)} subtle />
            </View>
          ) : null}
          {page === 'device' ? (
            <>
              <Text style={S.title}>Device</Text>
              <View style={S.panel}>
                <Text style={S.label}>CONNECTION</Text>
                <Text style={S.body} selectable>
                  {serverLabel(link.origin)}
                </Text>
                {me && (
                  <>
                    <Text style={S.muted}>Profile · {me.profile}</Text>
                    <Text style={S.muted}>Device · {me.id.slice(0, 6)}</Text>
                    <Text style={S.muted}>
                      Access expires {new Date(me.expires * 1000).toLocaleDateString()}
                    </Text>
                    <Text style={S.muted}>
                      Pairing covers all profiles on this computer at this address.
                    </Text>
                  </>
                )}
              </View>
              <Diagnostics timings={timings} />
              <View style={S.spacer} />
              <Button icon={Unplug} label="Unpair this phone" onPress={disconnect} subtle />
            </>
          ) : !me ? (
            !error &&
            (preview ? (
              <Connecting link={link} timings={timings} />
            ) : (
              <ActivityIndicator color={color.clay} />
            ))
          ) : page === 'today' ? (
            <Today data={data} ask={ask} />
          ) : page === 'history' ? (
            <>
              <Text style={S.title}>Chats</Text>
              <Button icon={Plus} label="New chat" onPress={() => switchChat(null)} />
              {sessions && !sessions.sessions.length && (
                <Text style={[S.muted, { marginTop: 18 }]}>
                  {sessions.enabled
                    ? 'No saved chats yet.'
                    : 'History is disabled for this profile.'}
                </Text>
              )}
              {sessions?.sessions.map((item) => (
                <Pressable
                  key={item.id}
                  accessibilityRole="button"
                  onPress={() => switchChat(item.id)}
                  style={S.line}
                >
                  <MessageCircle color={color.clay} size={18} />
                  <Text numberOfLines={2} style={[S.body, S.flex]}>
                    {item.title || 'Untitled chat'}
                  </Text>
                  <ChevronRight size={16} color={color.muted} />
                </Pressable>
              ))}
            </>
          ) : (
            <>
              <Text style={S.title}>Inbox</Text>
              <Text style={S.muted}>Delivered to your local Home inbox</Text>
              {inbox && !inbox.notifications.length && (
                <Text style={S.section}>No notifications yet</Text>
              )}
              {inbox?.notifications.map((item) => (
                <View key={item.id} style={S.panel}>
                  <View style={S.row}>
                    <Bell color={color.clay} size={17} />
                    <Text style={S.muted}>
                      {new Date(item.created * 1000).toLocaleString()}
                    </Text>
                  </View>
                  <Text selectable style={S.body}>
                    {item.body}
                  </Text>
                  <View style={[S.spread, { flexWrap: 'wrap' }]}>
                    <Pressable
                      accessibilityRole="button"
                      onPress={() =>
                        ask(
                          'Regarding this Home notification:\n> ' +
                            item.body.replaceAll('\n', '\n> ') +
                            '\n\n',
                        )
                      }
                      style={{ paddingVertical: 12 }}
                    >
                      <Text style={S.link}>Follow up in chat</Text>
                    </Pressable>
                    {item.read_at === null && (
                      <Pressable
                        accessibilityRole="button"
                        style={{ paddingVertical: 12 }}
                        onPress={() => mark(item.id)}
                      >
                        <Text style={S.link}>Mark read</Text>
                      </Pressable>
                    )}
                  </View>
                </View>
              ))}
            </>
          )}
        </ScrollView>
      )}
      {me && (
        <View
          style={[S.row, { borderTopWidth: 1, borderColor: color.line, paddingVertical: 6 }]}
        >
          {nav.map(({ id, label, icon: Icon }) => {
            const selected = page === id || (id === 'chat' && page === 'history');
            const ink = selected ? color.clay : color.muted;
            return (
              <Pressable
                key={id}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => {
                  if (page !== id) setPage(id);
                  else if (id !== 'chat' && !loading) void refresh(true);
                }}
                style={[S.flex, { alignItems: 'center', gap: 4, paddingVertical: 6 }]}
              >
                <View style={S.row}>
                  <Icon size={22} strokeWidth={selected ? 2.3 : 1.7} color={ink} />
                  {id === 'inbox' && unread > 0 && <Text style={S.link}>{unread}</Text>}
                </View>
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: selected ? '700' : '500',
                    color: ink,
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      )}
    </>
  );
}
function Today({ data, ask }: { data?: Agenda; ask: (text: string) => void }) {
  const rows = data ? timeline(data) : [];
  const next = rows.find((r) => r.next);
  return (
    <>
      <View style={[S.spread, { flexWrap: 'wrap', marginTop: 6, marginBottom: 4 }]}>
        <Text style={[S.title, { marginTop: 0, marginBottom: 0 }]}>Today</Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => ask('/today ')}
          style={({ pressed }) => [
            S.row,
            {
              paddingHorizontal: 15,
              minHeight: 44,
              borderRadius: 22,
              backgroundColor: color.tint,
              opacity: pressed ? 0.65 : 1,
            },
          ]}
        >
          <MessageCircle size={17} color={color.clay} />
          <Text style={S.link}>Ask Daily</Text>
        </Pressable>
      </View>
      {data && (
        <>
          <Text style={S.muted}>
            {data.date} · {data.timezone} · As of {data.as_of.slice(11, 16)}
          </Text>
          {data.home?.service && data.home.service !== 'running' && (
            <Text style={S.alert}>
              Home scheduler · {data.home.service}. Reminder delivery may be delayed.
            </Text>
          )}
          {data.incomplete?.length > 0 && (
            <Text style={S.alert}>Partial agenda · {data.incomplete.join(', ')}</Text>
          )}
          <View
            style={[
              S.spread,
              {
                flexWrap: 'wrap',
                marginTop: 17,
                borderBottomWidth: 1,
                borderBottomColor: color.line,
              },
            ]}
          >
            <Text style={[S.section, { marginTop: 0, marginBottom: 0 }]}>Agenda</Text>
            <Pressable
              accessibilityRole="button"
              style={[S.row, { minHeight: 44 }]}
              onPress={() => ask('Remind me to ')}
            >
              <Plus size={17} color={color.clay} />
              <Text style={S.link}>Reminder</Text>
            </Pressable>
          </View>
          {rows.map((e, i) => (
            <View key={i} style={S.line}>
              <Text style={[S.muted, { minWidth: 48, fontVariant: ['tabular-nums'] }]}>
                {e.time}
              </Text>
              {e.kind === 'event' ? (
                <CalendarDays size={17} color={color.green} />
              ) : (
                <Bell size={17} color={color.clay} />
              )}
              <View style={S.flex}>
                {e === next && <Text style={S.label}>UP NEXT</Text>}
                <Text style={[S.body, e.elapsed && S.muted]}>{e.title}</Text>
                {!!e.detail && <Text style={S.muted}>{e.detail}</Text>}
              </View>
              {e === next && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={'Remind me about ' + e.title}
                  style={[S.icon, { backgroundColor: color.tint, borderRadius: 22 }]}
                  onPress={() => {
                    const now = Math.max(Date.now(), Date.parse(data.as_of));
                    ask(e.startsAt > now ? eventReminder(e, now) : '/today');
                  }}
                >
                  <Bell size={19} color={color.clay} />
                </Pressable>
              )}
            </View>
          ))}
          {!rows.length && (
            <View style={[S.row, { paddingVertical: 18 }]}>
              <CalendarDays size={18} color={color.muted} />
              <Text style={[S.muted, S.flex]}>No events or reminders listed here.</Text>
            </View>
          )}
          {['overdue', 'today', 'undated', 'upcoming'].map((group) => {
            const list = data.tasks?.[group]?.tasks;
            if (!list?.length) return null;
            return (
              <View key={group}>
                <Section>
                  {
                    {
                      overdue: 'Overdue',
                      today: 'Due today',
                      undated: 'No due date',
                      upcoming: 'Upcoming tasks',
                    }[group]
                  }
                </Section>
                {list.map((task) => (
                  <Pressable
                    key={task.id}
                    style={S.line}
                    accessibilityRole="button"
                    onPress={() =>
                      ask(
                        'What should I know about task #' + task.id + ' “' + task.title + '”?',
                      )
                    }
                  >
                    <Circle color={color.muted} size={18} />
                    <Text style={[S.body, S.flex]}>{task.title}</Text>
                    <ArrowUpRight size={16} color={color.muted} />
                  </Pressable>
                ))}
              </View>
            );
          })}
        </>
      )}
    </>
  );
}
