import React, { useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ScrollViewProps,
} from 'react-native';
import { ChevronDown, Inbox, MessageCircle, Sun, X } from 'lucide-react-native';
import { Brand, S, color } from '../ui';
import { PageFrame, TabTrack } from './Motion';
import { sceneId, type Destination } from './scenes';
import { Material, useGlass } from './Material';

const tabs = [
  { id: 'today', label: 'Today', icon: Sun },
  { id: 'chat', label: 'Chat', icon: MessageCircle },
  { id: 'inbox', label: 'Inbox', icon: Inbox },
] as const;
type Tab = (typeof tabs)[number]['id'];
type Props = {
  children: ReactNode;
  showTabs: boolean;
  current: Destination;
  header?: ReactNode;
  chatPage: number;
  today: boolean;
  inbox: boolean;
  unread: number;
  onSelect: (tab: Tab) => void;
  closeDevice: () => void;
  refreshControl?: ScrollViewProps['refreshControl'];
};

export function PageHeader({
  profile,
  closing,
  loading,
  onPress,
}: {
  profile: string;
  closing: boolean;
  loading: boolean;
  onPress: () => void;
}) {
  const glass = useGlass();
  return (
    <View style={S.bar}>
      <Brand />
      <Pressable
        style={[S.row, styles.profile, glass && { paddingHorizontal: 15 }]}
        accessibilityRole="button"
        accessibilityLabel={closing ? 'Close device settings' : 'Device settings'}
        onPress={onPress}
      >
        <Material radius={22} interactive />
        {loading && <ActivityIndicator color={color.accent} />}
        <Text numberOfLines={1} style={[S.muted, { flexShrink: 1 }]}>
          {profile}
        </Text>
        {closing ? (
          <X color={color.muted} size={19} />
        ) : (
          <ChevronDown color={color.muted} size={16} />
        )}
      </Pressable>
    </View>
  );
}

// Only scrollable pages extend under the dock. In Chat the dock has a
// layout slot of its own so it can never cover the composer or keyboard.
export function Navigation({
  children,
  chatPage,
  header,
  showTabs,
  current,
  today,
  inbox,
  unread,
  onSelect,
  closeDevice,
  refreshControl,
}: Props) {
  const glass = useGlass();
  const [height, setHeight] = useState(0);
  const positions = useRef<Partial<Record<Destination, number>>>({});
  const initialOffset = useMemo(
    () => ({ x: 0, y: positions.current[current] ?? 0 }),
    [current],
  );
  const floating = showTabs && glass;
  const items = tabs.filter(({ id }) =>
    id === 'today' ? today : id === 'inbox' ? inbox : true,
  );
  const index = items.findIndex(({ id }) => id === current);
  return (
    <View style={S.flex} onAccessibilityEscape={current === 'device' ? closeDevice : undefined}>
      <PageFrame id={sceneId(current, chatPage, showTabs)}>
        {header}
        {current === 'chat' ? (
          <View style={[S.flex, floating && { paddingBottom: height + 4 }]}>{children}</View>
        ) : (
          <ScrollView
            key={current}
            contentOffset={initialOffset}
            onScroll={({ nativeEvent }) => {
              positions.current[current] = Math.max(0, nativeEvent.contentOffset.y);
            }}
            scrollEventThrottle={80}
            contentContainerStyle={[S.content, floating && { paddingBottom: height + 24 }]}
            scrollIndicatorInsets={floating ? { bottom: height + 8 } : undefined}
            refreshControl={refreshControl}
          >
            {children}
          </ScrollView>
        )}
      </PageFrame>
      {showTabs && (
        <View
          style={[
            S.row,
            glass ? styles.dock : styles.flat,
            floating && styles.floating,
            glass && { maxWidth: items.length * 120 },
          ]}
          onLayout={(e) => setHeight(e.nativeEvent.layout.height)}
          accessibilityRole="tablist"
        >
          {glass && <Material radius={36} />}
          <TabTrack index={index} count={items.length} select={(i) => onSelect(items[i].id)}>
            {items.map(({ id, label, icon: Icon }, i) => {
              const selected = i === index;
              const ink = selected ? color.accent : color.muted;
              const count = id === 'inbox' ? unread : 0;
              return (
                <Pressable
                  key={id}
                  accessibilityRole="tab"
                  accessibilityLabel={count > 0 ? label + ', ' + count + ' unread' : label}
                  accessibilityState={{ selected }}
                  onPress={() => onSelect(id)}
                  style={({ pressed }) => [
                    S.flex,
                    styles.item,
                    // On iOS the animated TabTrack paints the selected tab.
                    (selected ? Platform.OS !== 'ios' : pressed) && styles.highlight,
                  ]}
                >
                  <View>
                    <Icon size={22} strokeWidth={selected ? 2.3 : 1.7} color={ink} />
                    {count > 0 && (
                      <View pointerEvents="none" accessible={false} style={styles.unreadDot} />
                    )}
                  </View>
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 12, fontWeight: selected ? '700' : '500', color: ink }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </TabTrack>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  profile: { flexShrink: 1, minHeight: 44 },
  flat: { borderTopWidth: 1, borderColor: color.line, paddingVertical: 6 },
  dock: { width: '92%', alignSelf: 'center', padding: 5, gap: 0, marginBottom: 4 },
  floating: { position: 'absolute', bottom: 0 },
  item: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
    gap: 3,
    paddingVertical: 6,
    borderRadius: 30,
  },
  highlight: { backgroundColor: color.highlight },
  unreadDot: {
    position: 'absolute',
    top: -1,
    right: -4,
    width: 10,
    height: 10,
    borderRadius: 5,
    borderWidth: 1,
    borderColor: color.paper,
    backgroundColor: color.unread,
  },
});
