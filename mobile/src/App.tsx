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
  eventReminder,
} from './protocol';
import { Brand, Button, Hills, S, Section, color } from './ui';
import Pair from './Pair';
import { Chat } from './Chat';

type Page = 'today' | 'chat' | 'inbox' | 'history' | 'device';
export default function App() {
  const [link, setLink] = useState<Link | null>();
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
          <Remote link={link} forget={forget} />
        ) : (
          <Pair paired={setLink} />
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function Remote({ link, forget }: { link: Link; forget: () => Promise<void> }) {
  const [me, setMe] = useState<Me>();
  const [active, setActive] = useState(AppState.currentState !== 'background');
  const [page, setPage] = useState<Page>('today');
  const [data, setData] = useState<Agenda>();
  const [inbox, setInbox] = useState<Inbox>();
  const [sessions, setSessions] = useState<{
    enabled: boolean;
    sessions: Session[];
  }>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [draft, edit] = useState('');
  const [visit, setVisit] = useState(0);
  const current = useRef<string | null>(null);
  const drafts = useRef(new Map<string | null, string>());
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
      void SecureStore.setItemAsync('session.' + me.id, id).catch(() => {});
    },
    [me],
  );
  const switchChat = (id: string | null) => {
    drafts.current.set(current.current, draft);
    current.current = id;
    edit(id ? (drafts.current.get(id) ?? '') : '');
    setVisit((v) => v + 1);
    setPage('chat');
  };
  const syncInbox = useCallback(async () => {
    if (!me?.inbox) return;
    const n = ++lastInbox.current;
    try {
      const result = await request<Inbox>(link, '/inbox');
      if (n === lastInbox.current) setInbox(result);
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) expired();
    }
  }, [link, me, expired]);

  const refresh = useCallback(async () => {
    const n = ++generation.current;
    setLoading(true);
    setError('');
    try {
      if (!me) {
        const info = await request<Me>(link, '/me');
        const last = await SecureStore.getItemAsync('session.' + info.id).catch(() => null);
        if (n !== generation.current) return;
        current.current = last && /^[a-f0-9]{32}$/.test(last) ? last : null;
        if (!info.today) setPage('chat');
        setMe(info);
      } else if (page === 'today') {
        const agenda = await request<Agenda>(link, '/today');
        if (n === generation.current) setData(agenda);
      } else if (page === 'inbox') {
        const num = ++lastInbox.current;
        const list = await request<Inbox>(link, '/inbox');
        if (num === lastInbox.current && n === generation.current) setInbox(list);
      } else if (page === 'history') {
        const list = await request<{ enabled: boolean; sessions: Session[] }>(
          link,
          '/sessions',
        );
        if (n === generation.current) setSessions(list);
      }
    } catch (e) {
      if (n !== generation.current) return;
      if (e instanceof ApiError && e.status === 401) expired();
      else setError((e as Error).message);
    } finally {
      if (n === generation.current) setLoading(false);
    }
  }, [link, me, page, expired]);
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'inactive') setActive(state === 'active');
    });
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (active) void refresh();
    return () => {
      generation.current++;
    };
  }, [refresh, active]);
  useEffect(() => {
    if (!active || !me?.inbox || page === 'chat') return;
    if (page !== 'inbox') void syncInbox();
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
      <View style={S.bar}>
        <Brand />
        <Pressable
          style={[S.row, { flexShrink: 1, minHeight: 44 }]}
          accessibilityRole="button"
          accessibilityLabel="Device settings"
          onPress={() => setPage(page === 'device' ? (me?.today ? 'today' : 'chat') : 'device')}
        >
          <Text numberOfLines={1} style={[S.muted, { flexShrink: 1 }]}>
            {me?.profile ?? 'Device'}
          </Text>
          <ChevronDown color={color.muted} size={16} />
        </Pressable>
      </View>
      {page === 'chat' && me ? (
        active ? (
          <Chat
            key={visit}
            link={link}
            session={current.current}
            remember={remember}
            change={switchChat}
            draft={draft}
            edit={edit}
            showHistory={() => setPage('history')}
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
            <RefreshControl refreshing={loading} onRefresh={refresh} tintColor={color.clay} />
          }
        >
          {error ? (
            <View style={S.panel}>
              <Text style={S.alert}>{error}</Text>
              <Button label="Try again" onPress={refresh} subtle />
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
                  </>
                )}
              </View>
              <View style={S.spacer} />
              <Button icon={Unplug} label="Unpair this phone" onPress={disconnect} subtle />
            </>
          ) : !me ? (
            <View style={[S.flex, { justifyContent: 'center' }]}>
              {!error && <ActivityIndicator color={color.clay} />}
            </View>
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
                onPress={() => setPage(id)}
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
      <Text style={S.title}>Today</Text>
      {data && (
        <>
          <Text style={[S.muted, { marginBottom: 18 }]}>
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
          <View style={S.hero}>
            <Hills />
            <Text style={S.label}>{next ? 'ON THE CALENDAR' : 'DAILY'}</Text>
            <Text style={[S.h2, { width: '70%' }]}>{next?.title ?? 'Plan your day'}</Text>
            {next && (
              <Text style={[S.muted, { width: '65%' }]}>
                {next.time} · {next.detail}
              </Text>
            )}
            <Pressable
              style={[
                S.row,
                {
                  alignSelf: 'flex-start',
                  paddingHorizontal: 12,
                  minHeight: 44,
                  backgroundColor: color.panel,
                  borderRadius: 12,
                },
              ]}
              accessibilityRole="button"
              onPress={() => {
                if (!next) return ask('/today');
                const now = Math.max(Date.now(), Date.parse(data.as_of));
                ask(next.startsAt > now ? eventReminder(next, now) : '/today');
              }}
            >
              {next ? (
                <Bell size={16} color={color.clay} />
              ) : (
                <Sun size={16} color={color.clay} />
              )}
              <Text style={S.link}>{next ? 'Remind me' : 'Ask Daily'}</Text>
            </Pressable>
          </View>
          <View style={S.spread}>
            <Section>Agenda</Section>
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
                <Text style={[S.body, e.elapsed && S.muted]}>{e.title}</Text>
                {!!e.detail && <Text style={S.muted}>{e.detail}</Text>}
              </View>
            </View>
          ))}
          {!rows.length && <Text style={S.muted}>No events or reminders listed here.</Text>}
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
          <View style={S.spacer} />
          <Button
            label="Ask about today"
            icon={MessageCircle}
            subtle
            onPress={() => ask('/today ')}
          />
        </>
      )}
    </>
  );
}
