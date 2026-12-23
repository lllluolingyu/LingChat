import React, {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import {
  Animated,
  Easing,
  I18nManager,
  StyleSheet,
  useAnimatedValue,
  type ViewProps,
} from 'react-native';
import { requireNativeView, requireOptionalNativeModule } from 'expo';
import { S } from '../ui';
import { nextScene, type Scene } from './scenes';
import { useMotion } from './useMotion';

const NativeFrame = requireOptionalNativeModule('LingChatMotion')
  ? requireNativeView<ViewProps & { scene: Scene }>('LingChatMotion')
  : null;

export function PageFrame({ id, children }: PropsWithChildren<{ id: string }>) {
  const [scene, setScene] = useState(() => nextScene('', id));
  if (scene.id !== id) setScene(nextScene(scene.id, id));
  return NativeFrame ? (
    <NativeFrame style={S.bg} scene={scene}>
      {children}
    </NativeFrame>
  ) : (
    <ClientFrame scene={scene}>{children}</ClientFrame>
  );
}

// Expo Go does not contain the local native view. Keep the same child mounted
// and animate its position without changing the opacity of glass ancestors.
function ClientFrame({ scene, children }: PropsWithChildren<{ scene: Scene }>) {
  const motion = useMotion();
  const offset = useAnimatedValue(0);
  const previous = useRef(scene);
  const vertical = scene.effect === 'present' || scene.effect === 'dismiss';
  useLayoutEffect(() => {
    if (previous.current === scene) return;
    previous.current = scene;
    if (!motion || scene.effect === 'none') return;
    const rtl = I18nManager.isRTL ? -1 : 1;
    const start = { tab: 12, present: 42, dismiss: -42, push: 54 * rtl };
    offset.setValue(start[scene.effect]);
    Animated.timing(offset, {
      toValue: 0,
      duration: 260,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
    return () => offset.setValue(0);
  }, [scene, motion, offset]);
  return (
    <Animated.View
      style={[
        S.flex,
        { transform: [vertical ? { translateY: offset } : { translateX: offset }] },
      ]}
    >
      {children}
    </Animated.View>
  );
}

// One continuous highlight. A second tap redirects the spring from its
// current presentation position, without waiting for the first animation.
export function Selection({ index, width }: { index: number; width: number }) {
  const motion = useMotion();
  const position = useAnimatedValue(index);
  const translateX = useMemo(
    () => Animated.multiply(position, I18nManager.isRTL ? -width : width),
    [position, width],
  );
  useLayoutEffect(() => {
    if (!motion) {
      position.setValue(index);
      return;
    }
    Animated.spring(position, {
      toValue: index,
      stiffness: 440,
      damping: 34,
      mass: 0.85,
      useNativeDriver: true,
      isInteraction: false,
    }).start();
  }, [index, motion, position]);
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        styles.selection,
        {
          width,
          transform: [{ translateX }],
        },
      ]}
    />
  );
}

const styles = StyleSheet.create({
  selection: {
    position: 'absolute',
    start: 0,
    top: 0,
    bottom: 0,
    backgroundColor: 'rgba(164,71,41,0.11)',
    borderRadius: 30,
  },
});
