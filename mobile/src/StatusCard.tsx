import React from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { X } from 'lucide-react-native';
import type { SessionStatus, StatusReply } from './protocol';
import { statusDetails } from './status';
import { Action, color, S } from './ui';

function Snapshot({ data: s }: { data: SessionStatus }) {
  const info = statusDetails(s);
  return (
    <>
      <Text selectable style={styles.model}>
        {s.model}
      </Text>
      {!!s.runtime && <Text style={styles.secondary}>{s.runtime}</Text>}
      <View style={styles.usage}>
        <View style={styles.line}>
          <Text style={styles.heading}>Context usage</Text>
          <Text style={[styles.number, { color: color.clay }]}>
            {info.percentage.toFixed(1)}%
          </Text>
        </View>
        <View style={styles.track}>
          <View
            style={[styles.fill, { width: `${Math.max(0, Math.min(info.percentage, 100))}%` }]}
          />
          {info.threshold != null && (
            <View style={[styles.tick, { left: `${info.threshold}%` }]} />
          )}
        </View>
        <View style={styles.line}>
          <Text style={styles.secondary}>{info.tokens}</Text>
          <Text style={styles.secondary}>{info.legend}</Text>
        </View>
        <Text style={styles.headroom}>{info.headroom}</Text>
        <Text style={styles.secondary}>{info.meta}</Text>
      </View>
      <View style={styles.section}>
        <Text style={styles.heading}>Cache hit rate</Text>
        {info.rates.length === 0 ? (
          <Text style={styles.secondary}>Awaiting provider usage</Text>
        ) : (
          <View style={styles.rates}>
            {info.rates.map(({ label, value, detail }, i) => (
              <View key={label} style={[styles.rate, i > 0 && styles.divider]} accessible>
                <Text style={styles.secondary}>{label}</Text>
                <Text style={styles.percent}>{value}</Text>
                <Text style={styles.detail}>{detail}</Text>
              </View>
            ))}
          </View>
        )}
      </View>
      {s.compaction_count != null && (
        <View style={styles.section}>
          <View style={styles.line}>
            <Text style={styles.heading}>Compactions</Text>
            <Text style={styles.number}>{s.compaction_count.toLocaleString()}</Text>
          </View>
          {s.compaction_count > 0 && (
            <View style={styles.line}>
              {!!info.last && <Text style={styles.secondary}>{info.last}</Text>}
              {!!info.reduction && <Text style={styles.reduction}>{info.reduction}</Text>}
            </View>
          )}
        </View>
      )}
      <View style={styles.section}>
        <Text style={styles.detail}>{info.source}</Text>
      </View>
    </>
  );
}

export function StatusCard({ reply, close }: { reply: StatusReply; close: () => void }) {
  const meta = [reply.data?.profile, reply.data?.session].filter(Boolean).join(' · ');
  return (
    <Modal visible transparent animationType="fade" onRequestClose={close}>
      <SafeAreaView style={styles.overlay}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={close} />
        <View style={styles.card} accessibilityViewIsModal onAccessibilityEscape={close}>
          <View style={styles.header}>
            <View style={S.flex}>
              <Text accessibilityRole="header" style={styles.heading}>
                Session status
              </Text>
              {!!meta && <Text style={styles.secondary}>{meta}</Text>}
            </View>
            <Action label="Close session status" icon={X} onPress={close} />
          </View>
          <ScrollView contentContainerStyle={styles.content} bounces={false}>
            {reply.data ? (
              <Snapshot data={reply.data} />
            ) : (
              <Text selectable style={S.body}>
                {reply.text}
              </Text>
            )}
          </ScrollView>
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 16,
    backgroundColor: 'rgba(25, 20, 14, 0.42)',
  },
  card: {
    width: '100%',
    maxWidth: 440,
    maxHeight: '94%',
    borderRadius: 22,
    backgroundColor: color.panel,
    overflow: 'hidden',
  },
  header: {
    ...S.spread,
    borderBottomColor: color.line,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingVertical: 10,
    paddingLeft: 20,
    paddingRight: 10,
  },
  heading: { fontWeight: '600', fontSize: 16, color: color.ink },
  content: { padding: 20 },
  model: { fontWeight: '600', fontSize: 21, color: color.ink, marginBottom: 3 },
  secondary: {
    color: color.muted,
    fontSize: 13,
    lineHeight: 19,
    fontVariant: ['tabular-nums'],
  },
  usage: { marginTop: 18 },
  track: { height: 7, borderRadius: 4, backgroundColor: color.line, marginVertical: 10 },
  fill: { height: 7, borderRadius: 4, backgroundColor: color.clay },
  tick: {
    position: 'absolute',
    top: -5,
    bottom: -5,
    width: 4,
    marginLeft: -2,
    backgroundColor: color.ink,
    borderWidth: 1,
    borderColor: color.panel,
    borderRadius: 2,
  },
  line: { ...S.spread, flexWrap: 'wrap', columnGap: 6, rowGap: 2 },
  headroom: { fontSize: 13, lineHeight: 18, fontWeight: '500', color: color.ink, marginTop: 8 },
  number: { color: color.ink, fontSize: 16, fontWeight: '600', fontVariant: ['tabular-nums'] },
  rates: { flexDirection: 'row', marginTop: 4, gap: 10 },
  rate: { flex: 1, gap: 2 },
  divider: {
    paddingLeft: 12,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: color.line,
  },
  percent: { fontSize: 22, color: color.ink, fontWeight: '600', fontVariant: ['tabular-nums'] },
  detail: { fontSize: 12, lineHeight: 17, color: color.muted, fontVariant: ['tabular-nums'] },
  reduction: { color: color.ink, fontSize: 13, fontVariant: ['tabular-nums'] },
  section: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.line,
    paddingTop: 12,
    marginTop: 14,
    gap: 4,
  },
});
