import React, { useCallback, useEffect, useReducer, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, Text, View, RefreshControl } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import {
  ArrowUpRight,
  Bell,
  CalendarDays,
  Circle,
  MessageCircle,
  Plus,
  Unplug,
} from 'lucide-react-native';
import { clearOldCopies } from './useAttachments';
import { clearLink, loadLink } from './api';
import { type Agenda, type Link, timeline, serverLabel, eventReminder } from './protocol';
import { Button, S, Section, color } from './ui';
import Pair from './Pair';
import { Chat } from './Chat';
import { Connecting, Diagnostics } from './Diagnostics';
import { HomeHealth } from './HomeHealth';
import { homeWarning } from './health';
import { updatePreview } from './preview';
import { currentDay } from './content';
import { useRemote, type RemoteOptions } from './useRemote';
import { MaterialProvider, Material } from './chrome/Material';
import { navigateChat } from './chrome/scenes';
import { Navigation, PageHeader } from './chrome/Navigation';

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
  useEffect(clearOldCopies, []);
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
      <MaterialProvider>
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
                <ActivityIndicator color={color.accent} />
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
      </MaterialProvider>
    </SafeAreaProvider>
  );
}

function Remote(options: RemoteOptions) {
  const { link, profileChanged } = options;
  const {
    me,
    verified,
    saved,
    now,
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
    history,
    agendaChanged,
    marking,
    closeDevice,
    refresh,
    mark,
    disconnect,
    ask,
    select,
  } = useRemote(options, Alert.alert);
  const [chat, navigate] = useReducer(navigateChat, { visit: 0, page: 0 });

  function confirmUnpair() {
    Alert.alert(
      'Unpair this phone?',
      'Revoke this device on the server and remove its saved access.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Unpair',
          style: 'destructive',
          onPress: async () => {
            if (await disconnect()) return;
            Alert.alert(
              'Cannot reach the server',
              'If you forget this connection locally, revoke the phone in Devices on your computer.',
              [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Forget locally', style: 'destructive', onPress: options.forget },
              ],
            );
          },
        },
      ],
    );
  }

  return (
    <Navigation
      chatPage={chat.page}
      header={
        page !== 'chat' && (
          <PageHeader
            profile={me?.profile ?? 'Device'}
            loading={verified && loading === 'auto'}
            closing={page === 'device'}
            onPress={page === 'device' ? closeDevice : () => select('device')}
          />
        )
      }
      current={page}
      showTabs={!!me}
      today={!!me?.today}
      inbox={!!me?.inbox}
      unread={inbox?.unread ?? 0}
      onSelect={select}
      closeDevice={closeDevice}
      refreshControl={
        <RefreshControl
          refreshing={loading === 'pull'}
          onRefresh={() => {
            if (!loading) void refresh(true);
          }}
          tintColor={color.accent}
        />
      }
    >
      {page === 'chat' && me ? (
        retained ? (
          <Chat
            key={connectionGeneration}
            activity={activity}
            visit={chat.visit}
            cache={cache}
            timings={timings}
            link={link}
            session={session}
            remember={remember}
            change={(id) => {
              navigate('push');
              switchChat(id);
            }}
            selectFromHistory={(id) => {
              navigate('drawer');
              switchChat(id);
            }}
            draft={draft}
            focusDraft={focusDraft}
            attachments={attachments}
            edit={edit}
            profile={me.profile}
            profileId={me.profile_id}
            profileChanged={profileChanged}
            showDevice={() => select('device')}
            expired={expired}
            syncInbox={syncInbox}
            agendaChanged={agendaChanged}
            verified={verified}
            retryStartup={!verified && error ? () => void refresh(true) : undefined}
            noteSession={history.note}
            history={history}
          />
        ) : (
          <View style={S.flex} />
        )
      ) : (
        <>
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
              {verified && me?.health && (
                <HomeHealth
                  link={link}
                  activity={activity}
                  profileId={me.profile_id}
                  profileChanged={profileChanged}
                  expired={expired}
                />
              )}
              <Diagnostics timings={timings} />
              <View style={S.spacer} />
              <Button icon={Unplug} label="Unpair this phone" onPress={confirmUnpair} subtle />
            </>
          ) : !me || (!verified && page === 'today') ? (
            <Connecting
              snapshot={saved && currentDay(saved, now) ? saved : undefined}
              now={now}
              offline={!!error}
            />
          ) : page === 'today' ? (
            <Today
              data={data && currentDay(data, now) ? data : undefined}
              now={now}
              ask={ask}
            />
          ) : (
            <>
              <Text style={S.title}>Inbox</Text>
              <Text style={S.muted}>Delivered to your local Home inbox</Text>
              {!inbox && !error && <ActivityIndicator color={color.accent} />}
              {inbox && !inbox.notifications.length && (
                <Text style={S.section}>No notifications yet</Text>
              )}
              {inbox?.notifications.map((item) => (
                <View key={item.id} style={S.panel}>
                  <View style={S.row}>
                    <Bell color={color.rose} size={17} />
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
                        disabled={marking.includes(item.id)}
                        style={{ paddingVertical: 12, minHeight: 44 }}
                        onPress={() => mark(item.id)}
                      >
                        <Text style={S.link}>
                          {marking.includes(item.id) ? 'Saving…' : 'Mark read'}
                        </Text>
                      </Pressable>
                    )}
                  </View>
                </View>
              ))}
            </>
          )}
        </>
      )}
    </Navigation>
  );
}
function Today({
  data,
  now,
  ask,
}: {
  data?: Agenda;
  now: number;
  ask: (text: string) => void;
}) {
  const rows = data ? timeline(data, now) : [];
  const warning = homeWarning(data?.home);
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
              transform: [{ scale: pressed ? 0.97 : 1 }],
            },
          ]}
        >
          <Material radius={22} solid={{ backgroundColor: color.tint }} interactive />
          <MessageCircle size={17} color={color.accent} />
          <Text style={S.link}>Ask Daily</Text>
        </Pressable>
      </View>
      {data && (
        <>
          <Text style={S.muted}>
            {data.date} · {data.timezone} · As of {data.as_of.slice(11, 16)}
          </Text>
          {warning ? <Text style={S.alert}>{warning}</Text> : null}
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
              <Plus size={17} color={color.accent} />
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
                <Bell size={17} color={color.accent} />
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
                  style={S.icon}
                  onPress={() => {
                    const now = Math.max(Date.now(), Date.parse(data.as_of));
                    ask(e.startsAt > now ? eventReminder(e, now) : '/today');
                  }}
                >
                  <Material radius={22} solid={{ backgroundColor: color.tint }} interactive />
                  <Bell size={19} color={color.accent} />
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
