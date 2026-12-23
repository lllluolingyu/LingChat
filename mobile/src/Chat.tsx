import React, { useDeferredValue, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  Platform,
  type ScrollView,
  Text,
  View,
  Pressable,
  KeyboardAvoidingView,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Copy, ShieldCheck, RefreshCw } from 'lucide-react-native';
import { Button, Mark, S, color } from './ui';
import { AttachmentTray } from './AttachmentTray';
import { DeliveryLabel } from './DeliveryLabel';
import { MessageRow } from './MessageRow';
import { MarkdownReply } from './MarkdownReply';
import { StatusCard } from './StatusCard';
import { runsOnSelection, serverLabel } from './protocol';
import { type ChatSessionOptions, useChatSession } from './useChatSession';
import { useChatHistory } from './useChatHistory';
import { HistoryDrawer } from './chrome/HistoryDrawer';
import { Composer, Thread } from './chrome/ChatControls';

type ConversationProps = ChatSessionOptions & {
  profile: string;
  showDevice: () => void;
};

type Props = ConversationProps & {
  visit: number;
  selectFromHistory: (id: string | null) => void;
};

// Only the conversation is keyed. Its socket, scroll and composer reset on
// a switch, while the same drawer stays on screen for its entire exit.
export function Chat({ visit, selectFromHistory, ...options }: Props) {
  const history = useChatHistory(options);
  return (
    <>
      <Conversation key={visit} {...options} history={history} />
      <HistoryDrawer history={history} current={options.session} onSelect={selectFromHistory} />
    </>
  );
}

function Conversation({
  showDevice,
  profile,
  history,
  ...options
}: ConversationProps & {
  history: ReturnType<typeof useChatHistory>;
}) {
  const { link, change, draft, attachments, edit } = options;
  const { picking } = attachments;
  const [openingTitle] = useState(() => {
    if (!history.visible) return;
    if (options.session === null) return 'New chat';
    return (
      history.list?.sessions.find((item) => item.id === options.session)?.title ||
      'Untitled chat'
    );
  });
  const insets = useSafeAreaInsets();
  const [showSources, setShowSources] = useState(false);
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const bottom = useRef(true);
  const [showJump, setShowJump] = useState(false);
  function followLatest() {
    if (bottom.current) scroll.current?.scrollToEnd({ animated: false });
  }

  const {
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
    hints,
    submit,
    decide,
    fork,
    stop,
    dismissStatus,
  } = useChatSession(options, {
    onError: Alert.alert,
    onSubmitted(checkingStatus) {
      setShowSources(false);
      if (checkingStatus) Keyboard.dismiss();
      else {
        bottom.current = true;
        setShowJump(false);
      }
    },
  });
  const partial = useDeferredValue(chat.partial);
  const latestDelivery = chat.rows.at(-1)?.delivery;
  const runOnEnter = hints[0] && runsOnSelection(hints[0]);
  return (
    <KeyboardAvoidingView
      style={S.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top : 0}
    >
      <Thread
        scrollRef={scroll}
        jump={showJump}
        toolbar={{
          title:
            state === 'online'
              ? title
              : (
                  {
                    busy: 'Open elsewhere',
                    connecting: openingTitle ?? 'Connecting…',
                    offline: 'Reconnecting…',
                  } as const
                )[state],
          profile,
          onHistory: () => {
            Keyboard.dismiss();
            history.setVisible(true);
          },
          onNew: () => change(null),
          onDevice: showDevice,
        }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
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
            {chat.running &&
              !chat.checkingStatus &&
              ready &&
              !chat.approvals.length &&
              (!latestDelivery || latestDelivery.state === 'sent') && (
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
      </Thread>
      {chat.statusDelivery && (
        <View style={[S.row, { alignSelf: 'flex-end', marginRight: 20 }]}>
          <Text style={S.muted}>/status</Text>
          <DeliveryLabel state={chat.statusDelivery.state} />
        </View>
      )}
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
      {state !== 'busy' && !(uploading && chat.running) && (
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
        <Composer
          input={{
            editable: !uploading,
            onFocus: () => setShowSources(false),
            maxLength: 30000,
            value: uploading && chat.running ? '' : draft,
            onChangeText: edit,
            submitBehavior: runOnEnter ? 'submit' : 'newline',
            onSubmitEditing: ({ nativeEvent }) => {
              if (runOnEnter && nativeEvent.text === draft) submit(hints[0].name);
            },
          }}
          sourcesOpen={showSources}
          canAttach={canAttach}
          onAttach={() => {
            Keyboard.dismiss();
            setShowSources(!showSources);
          }}
          running={chat.running}
          enabled={chat.running ? ready : canSubmit}
          onPress={
            chat.running
              ? stop
              : () => {
                  setShowSources(false);
                  void submit(draft.trim());
                }
          }
        />
      )}
      {!history.visible && chat.status && (
        <StatusCard reply={chat.status} close={dismissStatus} />
      )}
    </KeyboardAvoidingView>
  );
}
