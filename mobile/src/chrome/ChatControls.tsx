import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Pressable,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ScrollViewProps,
  type TextInputProps,
} from 'react-native';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  History,
  Paperclip,
  Plus,
  Square,
  X,
} from 'lucide-react-native';
import { Action, S, color } from '../ui';
import { Material, useGlass } from './Material';

type ToolbarProps = {
  title: string;
  profile: string;
  onHistory: () => void;
  onDevice: () => void;
  onNew: () => void;
};

function Toolbar({ title, profile, onHistory, onDevice, onNew }: ToolbarProps) {
  return (
    <View style={[S.spread, styles.toolbar]}>
      <Action label="Chat history" icon={History} onPress={onHistory} />
      <Pressable
        onPress={onDevice}
        accessibilityRole="button"
        accessibilityHint="Open device settings"
        style={[S.flex, styles.title]}
      >
        <Material radius={25} interactive />
        <Text numberOfLines={1} style={[S.body, { fontWeight: '600' }]}>
          {title}
        </Text>
        <View style={[S.row, { gap: 4 }]}>
          <Text numberOfLines={1} style={styles.profile}>
            {profile}
          </Text>
          <ChevronDown color={color.muted} size={13} />
        </View>
      </Pressable>
      <Action label="New chat" icon={Plus} onPress={onNew} />
    </View>
  );
}

export function Thread({
  toolbar,
  scrollRef,
  jump,
  children,
  ...scrollProps
}: ScrollViewProps & {
  toolbar: ToolbarProps;
  scrollRef: React.RefObject<React.ComponentRef<typeof ScrollView> | null>;
  jump: boolean;
  children: ReactNode;
}) {
  const glass = useGlass();
  const [height, setHeight] = useState(64);
  return (
    <View style={S.flex}>
      <View
        pointerEvents="box-none"
        onLayout={(e) => setHeight(e.nativeEvent.layout.height)}
        style={glass && styles.overlay}
      >
        {glass && <View pointerEvents="none" style={styles.edge} />}
        <Toolbar {...toolbar} />
      </View>
      <ScrollView
        {...scrollProps}
        ref={scrollRef}
        scrollIndicatorInsets={glass ? { top: height } : undefined}
        contentContainerStyle={[S.content, { gap: 13, paddingTop: 16 + (glass ? height : 0) }]}
      >
        {children}
      </ScrollView>
      {jump && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Scroll to latest"
          onPress={() => scrollRef.current?.scrollToEnd({ animated: true })}
          style={[S.icon, styles.jump]}
        >
          {({ pressed }) => (
            <>
              <Material
                radius={22}
                interactive
                solid={{
                  ...styles.solidJump,
                  backgroundColor: pressed ? color.tint : color.panel,
                }}
              />
              <ArrowDown color={color.ink} size={19} pointerEvents="none" />
            </>
          )}
        </Pressable>
      )}
    </View>
  );
}

type ComposerProps = {
  input: TextInputProps;
  sourcesOpen: boolean;
  canAttach: boolean;
  onAttach: () => void;
  onSteer?: () => void;
  running: boolean;
  enabled: boolean;
  onPress: () => void;
};

export function Composer({
  input,
  sourcesOpen,
  canAttach,
  onAttach,
  onSteer,
  running,
  enabled,
  onPress,
}: ComposerProps) {
  const field = useRef<React.ComponentRef<typeof TextInput>>(null);
  const { autoFocus, ...fieldProps } = input;
  useEffect(() => {
    if (!autoFocus) return;
    // Keep the iOS keyboard out of the page's transition snapshot.
    const timer = setTimeout(() => field.current?.focus(), Platform.OS === 'ios' ? 260 : 0);
    return () => clearTimeout(timer);
  }, [autoFocus]);
  return (
    <View style={[S.row, styles.composer]}>
      <Material radius={28} solid={styles.solidComposer} />
      <Action
        plain
        label={sourcesOpen ? 'Close attachments' : 'Attach a photo or file'}
        icon={sourcesOpen ? X : Paperclip}
        disabled={!canAttach}
        onPress={onAttach}
      />
      <TextInput
        ref={field}
        {...fieldProps}
        multiline
        placeholder="Message LingChat…"
        placeholderTextColor={color.muted}
        selectionColor={Platform.OS === 'android' ? color.highlight : color.accent}
        cursorColor={color.accent}
        accessibilityLabel="Message"
        style={[S.body, styles.field]}
      />
      {running && onSteer && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Steer response"
          accessibilityHint="Send this instruction at the next safe step"
          onPress={onSteer}
          style={({ pressed }) => [styles.steer, pressed && { opacity: 0.6 }]}
        >
          <Text style={[S.body, { color: color.accent, fontWeight: '600' }]}>Steer</Text>
        </Pressable>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={running ? 'Stop response' : 'Send message'}
        disabled={!enabled}
        onPress={onPress}
        style={({ pressed }) => [
          S.icon,
          styles.send,
          running && { backgroundColor: color.ink },
          { opacity: !enabled ? 0.4 : pressed ? 0.75 : 1 },
        ]}
      >
        {running ? (
          <Square size={16} color={color.panel} fill={color.panel} />
        ) : (
          <ArrowUp size={22} color={color.panel} />
        )}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  toolbar: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    minHeight: 58,
    width: '100%',
    maxWidth: 650,
    alignSelf: 'center',
  },
  overlay: { position: 'absolute', left: 0, right: 0, top: 0, zIndex: 1 },
  // Soften the last line of scrolling text in the spaces between controls.
  edge: {
    ...StyleSheet.absoluteFill,
    bottom: -14,
    backgroundImage: `linear-gradient(to bottom, ${color.paper}, ${color.paper}ed 70%, ${color.paper}00)`,
  },
  title: {
    paddingHorizontal: 14,
    paddingVertical: 4,
    maxWidth: 246,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
  },
  profile: { color: color.muted, fontSize: 13, flexShrink: 1 },
  jump: { position: 'absolute', bottom: 12, alignSelf: 'center' },
  solidJump: {
    borderWidth: 1,
    borderColor: color.line,
    boxShadow: `0 2px 10px ${color.shadow}`,
  },
  composer: {
    marginBottom: 10,
    padding: 6,
    gap: 4,
    width: '92%',
    maxWidth: 630,
    alignSelf: 'center',
  },
  solidComposer: {
    backgroundColor: color.panel,
    borderColor: color.line,
    borderWidth: 1,
    borderRadius: 23,
  },
  field: { flex: 1, minHeight: 44, maxHeight: 140, paddingVertical: 10 },
  steer: { minHeight: 44, minWidth: 54, alignItems: 'center', justifyContent: 'center' },
  send: { borderRadius: 22, backgroundColor: color.primary },
});
