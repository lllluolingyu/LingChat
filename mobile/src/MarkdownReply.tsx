import React, { memo, useState } from 'react';
import {
  Alert,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import type { MarkedToken, Token, Tokens } from 'marked';
import { inlineRuns, markdownBlocks, tableColumns } from './markdown';
import { color, Mark, S, serif } from './ui';

const mono = Platform.OS === 'ios' ? 'Menlo' : 'monospace';

function openLink(href: string) {
  Alert.alert('Open link?', href, [
    { text: 'Cancel', style: 'cancel' },
    {
      text: 'Open',
      onPress: () => {
        Linking.openURL(href).catch(() => Alert.alert('Could not open this link.'));
      },
    },
  ]);
}

function inline(tokens: Token[]) {
  return inlineRuns(tokens).map(({ text, bold, italic, strike, code, href }, i) => (
    <Text
      key={i}
      style={[
        bold && styles.bold,
        italic && styles.italic,
        strike && styles.strike,
        code && styles.inlineCode,
        href && styles.link,
      ]}
      accessibilityRole={href ? 'link' : undefined}
      onPress={href ? () => openLink(href) : undefined}
    >
      {text}
    </Text>
  ));
}

function Table({ table }: { table: Tokens.Table }) {
  const [available, setAvailable] = useState(0);
  const { fontScale } = useWindowDimensions();
  const widths = tableColumns(table, available, fontScale);
  return (
    <View style={styles.box}>
      <ScrollView
        horizontal
        nestedScrollEnabled
        alwaysBounceHorizontal={false}
        onLayout={(event) => setAvailable(event.nativeEvent.layout.width)}
      >
        <View style={{ minWidth: available }}>
          {[table.header, ...table.rows].map((row, index) => (
            <View key={index} style={[styles.row, index === 0 ? styles.head : styles.border]}>
              {row.map((cell, i) => (
                <Text
                  selectable
                  key={i}
                  style={[
                    styles.cell,
                    { width: widths[i], textAlign: cell.align ?? 'left' },
                    cell.header && styles.columnTitle,
                  ]}
                >
                  {inline(cell.tokens)}
                </Text>
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}

function blocks(tokens: Token[], depth = 0): React.ReactNode {
  return tokens.map((token, i) => {
    const t = token as MarkedToken;
    if (depth > 12)
      return (
        <Text key={i} selectable style={styles.body}>
          {t.raw}
        </Text>
      );
    switch (t.type) {
      case 'space':
      case 'def':
      case 'checkbox':
        return null;
      case 'hr':
        return <View key={i} style={styles.border} />;
      case 'heading':
        return (
          <Text
            key={i}
            selectable
            accessibilityRole="header"
            style={[
              styles.heading,
              t.depth === 1 ? styles.h1 : t.depth === 2 ? styles.h2 : styles.h3,
            ]}
          >
            {inline(t.tokens)}
          </Text>
        );
      case 'blockquote':
        return (
          <View key={i} style={styles.quote}>
            {blocks(t.tokens, depth + 1)}
          </View>
        );
      case 'list':
        return (
          <View key={i} style={{ gap: t.loose ? 12 : 7 }}>
            {t.items.map((item, n) => (
              <View key={n} style={styles.row}>
                <Text style={styles.marker}>
                  {item.task
                    ? item.checked
                      ? '☑'
                      : '☐'
                    : t.ordered
                      ? String(Number(t.start) + n) + '.'
                      : '•'}
                </Text>
                <View style={styles.item}>{blocks(item.tokens, depth + 1)}</View>
              </View>
            ))}
          </View>
        );
      case 'code':
        return (
          <View key={i} style={styles.box}>
            {!!t.lang && (
              <Text style={styles.language} numberOfLines={1}>
                {t.lang.split(/\s/)[0]}
              </Text>
            )}
            <ScrollView horizontal nestedScrollEnabled>
              <Text selectable style={styles.code}>
                {t.text}
              </Text>
            </ScrollView>
          </View>
        );
      case 'table':
        return <Table key={i} table={t} />;
      case 'paragraph':
      case 'text':
        return (
          <Text key={i} selectable style={styles.body}>
            {t.tokens ? inline(t.tokens) : t.text}
          </Text>
        );
      default:
        return (
          <Text key={i} selectable style={styles.body}>
            {t.raw}
          </Text>
        );
    }
  });
}

// Typing a draft or receiving a delta shouldn't reparse previous replies.
export const MarkdownReply = memo(function MarkdownReply({ text }: { text: string }) {
  return (
    <View style={S.group}>
      <Mark size={28} />
      {blocks(markdownBlocks(text))}
    </View>
  );
});

const styles = StyleSheet.create({
  body: { fontFamily: serif, color: color.ink, fontSize: 18, lineHeight: 28 },
  heading: { fontFamily: serif, color: color.ink, fontWeight: '700', marginTop: 5 },
  h1: { fontSize: 25, lineHeight: 33 },
  h2: { fontSize: 22, lineHeight: 30 },
  h3: { fontSize: 19, lineHeight: 27 },
  bold: { fontWeight: '700' },
  italic: { fontStyle: 'italic' },
  strike: { textDecorationLine: 'line-through' },
  link: { color: color.accent, textDecorationLine: 'underline' },
  inlineCode: { fontFamily: mono, fontSize: 15, backgroundColor: color.tint },
  code: { fontFamily: mono, fontSize: 14, lineHeight: 21, color: color.ink, padding: 12 },
  language: {
    ...S.label,
    backgroundColor: color.tint,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  quote: { gap: 8, borderLeftWidth: 3, borderLeftColor: color.sky, paddingLeft: 13 },
  row: { flexDirection: 'row' },
  marker: {
    color: color.accent,
    fontSize: 17,
    lineHeight: 28,
    minWidth: 21,
    paddingRight: 6,
    fontWeight: '600',
  },
  item: { flex: 1, gap: 7 },
  box: {
    backgroundColor: color.panel,
    overflow: 'hidden',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: color.line,
  },
  border: { borderTopColor: color.line, borderTopWidth: 1 },
  head: { backgroundColor: color.tint },
  columnTitle: { fontWeight: '600' },
  cell: {
    color: color.ink,
    fontSize: 15,
    lineHeight: 21,
    fontVariant: ['tabular-nums'],
    paddingHorizontal: 11,
    paddingVertical: 8,
  },
});
