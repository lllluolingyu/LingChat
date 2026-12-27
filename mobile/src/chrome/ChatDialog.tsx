import React, { type ReactNode } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { X } from 'lucide-react-native';
import { Action, color, S } from '../ui';

export function ChatDialog({
  title,
  meta,
  close,
  children,
}: {
  title: string;
  meta?: string;
  close: () => void;
  children: ReactNode;
}) {
  return (
    <Modal visible transparent animationType="fade" onRequestClose={close}>
      <SafeAreaView style={styles.overlay}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={close} />
        <View style={styles.card} accessibilityViewIsModal onAccessibilityEscape={close}>
          <View style={styles.header}>
            <View style={S.flex}>
              <Text accessibilityRole="header" style={styles.heading}>
                {title}
              </Text>
              {!!meta && <Text style={styles.subtitle}>{meta}</Text>}
            </View>
            <Action label={'Close ' + title.toLowerCase()} icon={X} onPress={close} />
          </View>
          <ScrollView key={title} contentContainerStyle={styles.content} bounces={false}>
            {children}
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
    backgroundColor: color.backdrop,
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
  subtitle: { color: color.muted, fontSize: 13, lineHeight: 19 },
});
