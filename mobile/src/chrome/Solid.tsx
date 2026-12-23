import React from 'react';
import { StyleSheet, View, type ViewStyle } from 'react-native';

export type MaterialProps = {
  radius: number;
  solid?: ViewStyle;
  tint?: string;
  interactive?: boolean;
};

// Only the background changes. Buttons and the TextInput keep their native
// identity, keyboard focus and accessibility state when the material changes.
export function Solid({ radius, solid }: MaterialProps) {
  if (!solid) return null;
  return (
    <View
      pointerEvents="none"
      accessible={false}
      style={[StyleSheet.absoluteFill, { borderRadius: radius }, solid]}
    />
  );
}
