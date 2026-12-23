import React, { memo, useEffect, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Check, Copy, FileText, GitFork, Image as Picture } from 'lucide-react-native';
import { color, S } from './ui';
import { DeliveryLabel } from './DeliveryLabel';
import { MarkdownReply } from './MarkdownReply';
import type { Row } from './protocol';
import { fileLabel } from './attachments';

function MessageActions({ row, fork, enabled }: Props) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    try {
      if (!(await Clipboard.setStringAsync(row.text))) throw Error();
      setCopied(true);
    } catch {
      Alert.alert('Could not copy message');
    }
  }
  const CopyIcon = copied ? Check : Copy;
  const ink = copied ? color.green : color.muted;
  const seq = row.seq;
  return (
    <View style={[S.row, { gap: 18, marginVertical: -4 }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={copied ? 'Copied' : 'Copy message'}
        onPress={copy}
        style={({ pressed }) => [S.row, { minHeight: 44, gap: 5, opacity: pressed ? 0.5 : 1 }]}
      >
        <CopyIcon size={15} color={ink} />
        <Text style={{ color: ink, fontSize: 13 }}>{copied ? 'Copied' : 'Copy'}</Text>
      </Pressable>
      {row.role === 'assistant' && seq !== undefined && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Fork from this reply"
          accessibilityHint="Open a new chat with all messages through this reply"
          disabled={!enabled}
          onPress={() => fork(seq)}
          style={({ pressed }) => [
            S.row,
            { minHeight: 44, gap: 5, opacity: pressed || !enabled ? 0.5 : 1 },
          ]}
        >
          <GitFork size={15} color={color.muted} />
          <Text style={{ color: color.muted, fontSize: 13 }}>Fork</Text>
        </Pressable>
      )}
    </View>
  );
}

type Props = { row: Row; enabled: boolean; fork: (seq: number) => void };

export const MessageRow = memo(function MessageRow(props: Props) {
  const { row } = props;
  if (row.role === 'note')
    return (
      <Text selectable style={S.muted}>
        {row.text}
      </Text>
    );
  if (row.role === 'assistant')
    return (
      <View>
        <MarkdownReply text={row.text} />
        <MessageActions {...props} />
      </View>
    );
  return (
    <View style={{ maxWidth: '91%', alignSelf: 'flex-end', alignItems: 'flex-end' }}>
      <View
        style={{
          gap: 8,
          backgroundColor: color.bubble,
          borderRadius: 17,
          borderBottomRightRadius: 4,
          padding: 13,
        }}
      >
        {row.attachments?.map((file, i) => {
          const Icon = file.kind === 'image' ? Picture : FileText;
          return (
            <View style={S.row} key={i}>
              <Icon size={18} color={color.rose} />
              <Text
                numberOfLines={1}
                ellipsizeMode="middle"
                style={{ color: color.ink, flexShrink: 1 }}
              >
                {file.name}
              </Text>
              <Text style={S.muted}>{fileLabel(file.size)}</Text>
            </View>
          );
        })}
        {!!row.text && (
          <Text selectable style={S.body}>
            {row.text}
          </Text>
        )}
      </View>
      <View style={[S.row, { gap: 16 }]}>
        {!!row.text && <MessageActions {...props} />}
        {!row.synthetic && <DeliveryLabel state={row.delivery?.state ?? 'sent'} />}
      </View>
    </View>
  );
});
