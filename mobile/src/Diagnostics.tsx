import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { ChevronDown, ChevronUp } from 'lucide-react-native';
import type { Link } from './protocol';
import { readPreview } from './preview';
import { S, color } from './ui';
import type { Timings } from './timings';

export function Connecting({ link, timings }: { link: Link; timings: Timings }) {
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof readPreview>>>();
  useEffect(() => {
    let disposed = false;
    const start = performance.now();
    void readPreview(link).then((data) => {
      if (data && !disposed) {
        timings.record('Preview', start);
        setSnapshot(data);
      }
    });
    return () => {
      disposed = true;
    };
  }, [link, timings]);
  if (!snapshot)
    return (
      <View style={[S.flex, { justifyContent: 'center' }]}>
        <ActivityIndicator color={color.clay} />
      </View>
    );
  return (
    <>
      <View style={S.spread}>
        <Text style={S.title}>Today</Text>
        <ActivityIndicator color={color.clay} />
      </View>
      <Text style={S.muted}>
        {snapshot.profile} · Saved at {snapshot.time} · Refreshing…
      </Text>
      <Text style={S.section}>Upcoming</Text>
      {snapshot.entries.map((e, i) => (
        <View style={S.line} key={i}>
          <Text style={S.muted}>{e.time}</Text>
          <Text style={[S.body, S.flex]}>{e.title}</Text>
        </View>
      ))}
      {!snapshot.entries.length && (
        <Text style={S.muted}>No upcoming events or reminders in the last update.</Text>
      )}
    </>
  );
}

export function Diagnostics({ timings }: { timings: Timings }) {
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
        <Icon size={17} color={color.clay} />
      </Pressable>
      {expanded && (
        <View style={S.panel}>
          <Text style={S.muted}>Time to receive data · latest first</Text>
          {timings.recent().map(({ action, ms }, i) => (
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
