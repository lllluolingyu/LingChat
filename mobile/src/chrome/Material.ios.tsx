import React, {
  createContext,
  useContext,
  useEffect,
  useState,
  type PropsWithChildren,
} from 'react';
import { AccessibilityInfo, StyleSheet } from 'react-native';
import { requireOptionalNativeModule } from 'expo';
import { Solid, type MaterialProps } from './Solid';
import { observeReduction } from './accessibility';

// Older development clients may predate this native module. Resolve the
// native view only after checking the linked binary and the runtime API.
function glassView() {
  if (!requireOptionalNativeModule('ExpoGlassEffect')) return null;
  const glass: typeof import('expo-glass-effect') = require('expo-glass-effect');
  return glass.isLiquidGlassAvailable() && glass.isGlassEffectAPIAvailable()
    ? glass.GlassView
    : null;
}

const Glass = glassView();
const Enabled = createContext(false);

export function MaterialProvider({ children }: PropsWithChildren) {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    if (Glass) return observeReduction(AccessibilityInfo, 'transparency', setEnabled);
  }, []);
  return <Enabled.Provider value={enabled}>{children}</Enabled.Provider>;
}

export function useGlass() {
  return useContext(Enabled);
}

export function Material(props: MaterialProps) {
  const enabled = useGlass();
  if (!enabled || !Glass) return <Solid {...props} />;
  return (
    <>
      {/* The outgoing Core Animation frame omits live backdrop effects.
          Keep white button labels readable while the frame slides away. */}
      {props.tint && <Solid radius={props.radius} solid={{ backgroundColor: props.tint }} />}
      <Glass
        accessible={false}
        pointerEvents={props.interactive ? 'auto' : 'none'}
        style={[StyleSheet.absoluteFill, { borderRadius: props.radius }]}
        colorScheme="light"
        glassEffectStyle="regular"
        tintColor={props.tint}
        isInteractive={props.interactive}
      />
    </>
  );
}
