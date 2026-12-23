import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Easing,
  FlatList,
  Modal,
  PanResponder,
  Pressable,
  StyleSheet,
  Text,
  View,
  useAnimatedValue,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, MessageCircle, Plus, RefreshCw, X } from 'lucide-react-native';
import type { useChatHistory } from '../useChatHistory';
import { Action, Button, S, color } from '../ui';
import { shouldSwitchChat } from './scenes';
import { useMotion } from './useMotion';

type Props = {
  history: ReturnType<typeof useChatHistory>;
  current: string | null;
  onSelect: (selection: string | null) => void;
};

export const HistoryDrawer = React.memo(function HistoryDrawer(props: Props) {
  const motion = useMotion();
  return props.history.visible ? <Drawer {...props} motion={motion} /> : null;
});

function Drawer({ history, current, onSelect, motion }: Props & { motion: boolean }) {
  const { list, error, refreshing, refresh, setVisible } = history;
  const insets = useSafeAreaInsets();
  const screen = useWindowDimensions();
  const left = insets.left + 8;
  const width = Math.min(380, Math.round((screen.width - insets.left - insets.right) * 0.81));
  const travel = left + width + 16;
  const progress = useAnimatedValue(motion ? 0 : 1);
  const closing = useRef(false);
  const [exiting, setExiting] = useState(false);
  useLayoutEffect(() => () => progress.stopAnimation(), [progress]);
  const translateX = useMemo(
    () => progress.interpolate({ inputRange: [0, 1], outputRange: [-travel, 0] }),
    [progress, travel],
  );
  const reveal = useCallback(() => {
    if (closing.current) return;
    if (!motion) return progress.setValue(1);
    Animated.spring(progress, {
      toValue: 1,
      stiffness: 370,
      damping: 36,
      mass: 0.9,
      useNativeDriver: true,
    }).start();
  }, [motion, progress]);

  const dismiss = useCallback(
    (selection?: string | null) => {
      if (closing.current) return;
      closing.current = true;
      if (shouldSwitchChat(current, selection)) onSelect(selection);
      setExiting(true);
    },
    [current, onSelect],
  );

  // Run the slide after React has committed the target behind the drawer.
  // No network round trip or animation callback gates the session change.
  useLayoutEffect(() => {
    if (!exiting) return;
    if (!motion) {
      setVisible(false);
      return;
    }
    const slide = Animated.timing(progress, {
      toValue: 0,
      duration: 210,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    slide.start(({ finished }) => {
      if (finished) setVisible(false);
    });
    return () => slide.stop();
  }, [exiting, motion, progress, setVisible]);

  // Keep the same gesture alive when a stream chunk or a list response arrives.
  const pan = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_, { dx, dy }) =>
          !closing.current && dx < -10 && -dx > Math.abs(dy) * 1.5,
        onPanResponderMove: (_, { dx }) => {
          if (motion && !closing.current)
            progress.setValue(Math.max(0, Math.min(1, 1 + dx / travel)));
        },
        onPanResponderRelease: (_, { dx, vx }) => {
          if (dx < -width * 0.27 || vx < -0.65) dismiss();
          else reveal();
        },
        onPanResponderTerminate: reveal,
      }),
    [dismiss, motion, progress, reveal, travel, width],
  );

  return (
    <Modal
      visible
      transparent
      animationType="none"
      presentationStyle="overFullScreen"
      statusBarTranslucent
      navigationBarTranslucent
      onShow={reveal}
      onRequestClose={() => dismiss()}
    >
      <View style={S.flex} accessibilityViewIsModal onAccessibilityEscape={() => dismiss()}>
        <Animated.View style={[StyleSheet.absoluteFill, styles.scrim, { opacity: progress }]}>
          <Pressable accessible={false} style={S.flex} onPress={() => dismiss()} />
        </Animated.View>
        <Animated.View
          {...pan.panHandlers}
          style={[
            styles.drawer,
            {
              width,
              left,
              top: insets.top + 5,
              bottom: Math.max(insets.bottom, 10),
              transform: [{ translateX }],
            },
          ]}
        >
          <View style={styles.header}>
            <View style={S.spread}>
              <Text accessibilityRole="header" style={[S.title, styles.title]}>
                Chats
              </Text>
              <Action label="Close chat history" icon={X} onPress={() => dismiss()} />
            </View>
            <Button label="New chat" icon={Plus} onPress={() => dismiss(null)} />
          </View>
          <FlatList
            data={list?.sessions ?? []}
            extraData={current}
            keyExtractor={(item) => item.id}
            style={S.flex}
            contentContainerStyle={styles.list}
            refreshing={refreshing && !!list}
            onRefresh={refresh}
            ListHeaderComponent={
              error ? (
                <View style={styles.message}>
                  <Text style={S.alert}>{error}</Text>
                  <Button label="Try again" icon={RefreshCw} subtle onPress={refresh} />
                </View>
              ) : history.cached ? (
                <Text style={S.muted}>Saved on this phone</Text>
              ) : undefined
            }
            ListEmptyComponent={
              !error ? (
                <View style={styles.message}>
                  {!list ? (
                    <ActivityIndicator color={color.accent} accessibilityLabel="Loading chats" />
                  ) : (
                    <Text style={S.muted}>
                      {list.enabled
                        ? 'No saved chats yet.'
                        : 'History is disabled for this profile.'}
                    </Text>
                  )}
                </View>
              ) : undefined
            }
            renderItem={({ item }) => {
              const selected = item.id === current;
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityHint={selected ? 'Return to this chat' : 'Open chat'}
                  onPress={() => dismiss(item.id)}
                  style={({ pressed }) => [
                    S.row,
                    styles.row,
                    (pressed || selected) && styles.active,
                  ]}
                >
                  <MessageCircle size={17} color={selected ? color.accent : color.muted} />
                  <Text numberOfLines={2} style={[S.flex, S.body, selected && styles.selected]}>
                    {item.title || 'Untitled chat'}
                  </Text>
                  {selected && <Check size={17} strokeWidth={2.4} color={color.accent} />}
                </Pressable>
              );
            }}
          />
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  scrim: { backgroundColor: color.backdrop },
  drawer: {
    position: 'absolute',
    backgroundColor: color.sidebar,
    borderRadius: 28,
    borderCurve: 'continuous',
    boxShadow: `0 8px 32px ${color.shadow}`,
    paddingBottom: 16,
  },
  header: { paddingHorizontal: 16, paddingTop: 14, paddingBottom: 15, gap: 15 },
  title: {
    fontSize: 32,
    marginTop: 0,
    marginBottom: 0,
    marginLeft: 5,
    flexShrink: 1,
  },
  list: { paddingHorizontal: 10, gap: 3, paddingBottom: 8 },
  row: { minHeight: 50, paddingHorizontal: 13, paddingVertical: 10, borderRadius: 16, gap: 12 },
  active: { backgroundColor: color.highlight },
  selected: { color: color.accent, fontWeight: '600' },
  message: { gap: 10, margin: 12 },
});
