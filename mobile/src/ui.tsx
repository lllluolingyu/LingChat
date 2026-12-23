import React, { type ReactNode } from 'react';
import { ActivityIndicator, Image, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Material } from './chrome/Material';
import Svg, { Path, Circle, G } from 'react-native-svg';
import { type LucideIcon } from 'lucide-react-native';
import { color } from './colors';

export { color };
export const serif = Platform.OS === 'ios' ? 'Georgia' : 'serif';

export function Mark({ size = 30 }: { size?: number }) {
  return (
    <Image
      accessible={false}
      source={require('../assets/avatar.png')}
      style={{ width: size, height: size, borderRadius: size / 4 }}
    />
  );
}

export function Hills() {
  return (
    <View
      pointerEvents="none"
      style={{
        position: 'absolute',
        bottom: 0,
        right: 0,
        width: '54%',
        aspectRatio: 204 / 164,
      }}
    >
      <Svg width="100%" height="100%" viewBox="0 0 204 164">
        <Circle cx="144" cy="48" r="21" fill={color.sunset} />
        <Path
          d="M77 41q4-2 8 2 3-6 9-6M90 51q4-2 7 1 3-4 7-3M68 53q3-2 5 1 2-4 5-4"
          fill="none"
          stroke={color.dusk}
          strokeWidth="1.3"
        />
        <G fill={color.sky}>
          <Path d="M49 105Q90 91 125 71T207 42V113H49Z" opacity=".12" />
          <Path d="M80 109Q112 86 138 80L181 62L205 54V114H80Z" opacity=".2" />
          <Path d="M102 113Q142 103 170 84T207 74V113Z" opacity=".38" />
          <Path d="M0 155L205 112V165H0Z" opacity=".1" />
          <Path
            d="M99 114h105m-112 4h39m14 0h51m-90 5h30m-62 6h47m12 0h41m-94 8h39m7 0h26m-92 6h70"
            stroke={color.sky}
            opacity=".55"
          />
          <Path d="M128 135h22l-4 3h-15zM139 119v14h-8zM141 123l4 10h-4z" />
          <Path d="M68 165Q124 154 156 140T206 122V165Z" opacity=".5" />
          <Path d="M106 165Q153 152 166 144T205 136V165Z" />
          {[
            [187, 79, 1.1],
            [198, 92, 1],
            [174, 100, 0.72],
            [164, 117, 0.48],
            [154, 122, 0.49],
            [145, 134, 0.34],
          ].map(([x, y, r]) => (
            <Path
              key={x}
              transform={'translate(' + x + ' ' + y + ') scale(' + r + ')'}
              d="M0 0l-4 14 2-1-6 12 4-2-7 14 6-3-9 14 12-3v16h3V45l12 3-8-14 5 3-7-14 4 2-5-12 2 1z"
            />
          ))}
        </G>
      </Svg>
    </View>
  );
}
export function Brand() {
  return (
    <View style={S.row}>
      <Mark />
      <Text accessibilityLabel="LingChat" style={S.brand}>
        Ling<Text style={{ color: color.rose }}>Chat</Text>
      </Text>
    </View>
  );
}
export function Button({
  label,
  onPress,
  icon: Icon,
  subtle = false,
  busy = false,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  icon?: LucideIcon;
  subtle?: boolean;
  busy?: boolean;
  disabled?: boolean;
}) {
  const ink = subtle ? color.accent : color.panel;
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled || busy}
      onPress={onPress}
      style={S.button}
    >
      {({ pressed }) => (
        <>
          <Material
            radius={25}
            tint={subtle ? undefined : color.primary}
            interactive={!disabled && !busy}
            solid={{
              backgroundColor: subtle ? color.tint : color.primary,
              borderRadius: 15,
              opacity: disabled ? 0.45 : 1,
            }}
          />
          <View
            pointerEvents="none"
            style={[
              S.row,
              { justifyContent: 'center', opacity: disabled ? 0.6 : pressed ? 0.72 : 1 },
            ]}
          >
            {busy ? (
              <ActivityIndicator color={ink} />
            ) : Icon ? (
              <Icon size={19} color={ink} />
            ) : null}
            <Text style={[S.buttonLabel, { color: ink }]}>{label}</Text>
          </View>
        </>
      )}
    </Pressable>
  );
}
export function Action({
  label,
  onPress,
  icon: Icon,
  plain = false,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  icon: LucideIcon;
  plain?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={S.icon}
    >
      {({ pressed }) => (
        <>
          {!plain && <Material radius={22} interactive={!disabled} />}
          <Icon
            size={22}
            color={color.accent}
            opacity={disabled ? 0.4 : pressed ? 0.6 : 1}
            pointerEvents="none"
          />
        </>
      )}
    </Pressable>
  );
}
export function Section({ children }: { children: ReactNode }) {
  return <Text style={S.section}>{children}</Text>;
}
export const S = StyleSheet.create({
  flex: { flex: 1 },
  bg: { flex: 1, backgroundColor: color.paper },
  content: {
    flexGrow: 1,
    paddingHorizontal: 22,
    paddingBottom: 22,
    width: '100%',
    maxWidth: 650,
    alignSelf: 'center',
  },
  row: { flexDirection: 'row', gap: 9, alignItems: 'center' },
  spread: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  bar: {
    paddingHorizontal: 20,
    minHeight: 62,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  brand: { color: color.ink, fontSize: 19, fontWeight: '700', letterSpacing: -0.55 },
  title: {
    fontFamily: serif,
    fontSize: 38,
    color: color.ink,
    letterSpacing: -1,
    marginTop: 10,
    marginBottom: 14,
  },
  section: {
    color: color.ink,
    fontSize: 17,
    fontWeight: '600',
    marginTop: 21,
    marginBottom: 9,
  },
  h2: { fontFamily: serif, fontSize: 26, letterSpacing: -0.4, color: color.ink },
  body: { color: color.ink, fontSize: 16, lineHeight: 23 },
  muted: { color: color.muted, fontSize: 14, lineHeight: 21 },
  label: { fontSize: 12, color: color.rose, fontWeight: '700', letterSpacing: 1.3 },
  link: { color: color.accent, fontSize: 15, fontWeight: '600' },
  alert: { color: color.danger, fontSize: 15, lineHeight: 21, marginVertical: 10 },
  hero: {
    borderRadius: 22,
    backgroundColor: color.bubble,
    backgroundImage: `linear-gradient(120deg, ${color.bubble}, ${color.paper} 50%, ${color.tint})`,
    padding: 20,
    overflow: 'hidden',
    minHeight: 162,
    justifyContent: 'center',
    gap: 7,
  },
  panel: {
    backgroundColor: color.panel,
    borderRadius: 18,
    padding: 16,
    gap: 10,
    marginVertical: 8,
    borderColor: color.line,
    borderWidth: 1,
  },
  line: {
    borderBottomColor: color.line,
    borderBottomWidth: StyleSheet.hairlineWidth,
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    paddingVertical: 12,
  },
  icon: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  button: {
    paddingHorizontal: 16,
    paddingVertical: 13,
    minHeight: 49,
    justifyContent: 'center',
  },
  buttonLabel: { fontSize: 16, fontWeight: '600', flexShrink: 1, textAlign: 'center' },
  input: {
    borderWidth: 1,
    borderColor: color.line,
    borderRadius: 16,
    backgroundColor: color.panel,
    color: color.ink,
    padding: 14,
    fontSize: 16,
  },
  spacer: { flex: 1, minHeight: 20 },
  group: { gap: 12 },
});
