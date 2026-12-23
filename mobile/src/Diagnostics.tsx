import React, { useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { ChevronDown, ChevronUp } from 'lucide-react-native';
import type { SavedView } from './content';
import { S, color } from './ui';
import type { Timings } from './timings';

export function Connecting({
  snapshot,
  now,
  offline,
}: {
  snapshot?: SavedView['agenda'];
  now: number;
  offline: boolean;
}) {
  if (!snapshot && offline) return null;
  if (!snapshot)
    return (
      <View style={[S.flex, { justifyContent: 'center', alignItems: 'center', gap: 14 }]}>
        <ActivityIndicator color={color.accent} />
        <Text style={S.muted}>Connecting to Home…</Text>
      </View>
    );
  const entries = snapshot.entries.filter((e) => !e.until || now < e.until);
  return (
    <>
      <Text style={S.title}>Today</Text>
      <Text style={S.muted}>
        {snapshot.date} · {snapshot.timezone} · Saved at {snapshot.time}
        {offline ? ' · Offline' : ''}
      </Text>
      <Text style={S.section}>Upcoming</Text>
      {entries.map((e, i) => (
        <View style={S.line} key={i}>
          <Text style={S.muted}>{e.time}</Text>
          <Text style={[S.body, S.flex]}>{e.title}</Text>
        </View>
      ))}
      {!entries.length && <Text style={S.muted}>No upcoming items in the saved preview.</Text>}
    </>
  );
}

export function Diagnostics({ timings }: { timings: Timings }) {
  const samples = useSyncExternalStore(timings.subscribe, timings.recent);
  const [expanded, toggle] = useState(false);
  const Icon = expanded ? ChevronUp : ChevronDown;
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={[S.spread, { minHeight: 52 }]}
        onPress={() => toggle(!expanded)}
      >
        <Text style={S.link}>Connection timings</Text>
        <Icon size={17} color={color.accent} />
      </Pressable>
      {expanded && (
        <View style={S.panel}>
          <Text style={S.muted}>Elapsed time · latest first</Text>
          {samples.map(({ action, ms }, i) => (
            <View key={i} style={S.spread}>
              <Text style={S.body}>{action}</Text>
              <Text style={[S.body, { fontVariant: ['tabular-nums'] }]}>{ms} ms</Text>
            </View>
          ))}
        </View>
      )}
    </>
  );
}
