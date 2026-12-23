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
  PanResponder,
  View,
  StyleSheet,
  useAnimatedValue,
  type ViewProps,
} from 'react-native';
import { requireNativeView, requireOptionalNativeModule } from 'expo';
import { S, color } from '../ui';
import { nextScene, tabPosition, type Scene } from './scenes';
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

// Taps stay with the tab buttons. Take over only intentional horizontal
// drags and switch pages once, on release, even if the finger crosses Chat.
export function TabTrack({
  children,
  index,
  count,
  select,
}: PropsWithChildren<{ index: number; count: number; select: (i: number) => void }>) {
  const motion = useMotion();
  const track = useRef<React.ComponentRef<typeof View>>(null);
  const left = useRef(0);
  const callback = useRef(select);
  callback.current = select;
  const [width, setWidth] = useState(0);
  const position = useAnimatedValue(Math.max(index, 0));
  const stretched = useAnimatedValue(1);
  const rtl = I18nManager.isRTL;
  const translateX = useMemo(
    () => Animated.multiply(position, (rtl ? -width : width) / count),
    [position, width, count, rtl],
  );
  const settle = useMemo(
    () => (destination: number) => {
      const spring = (value: Animated.Value, toValue: number) => {
        if (!motion) return value.setValue(toValue);
        Animated.spring(value, {
          toValue,
          stiffness: 440,
          damping: 35,
          mass: 0.85,
          useNativeDriver: true,
          isInteraction: false,
        }).start();
      };
      spring(position, Math.max(0, destination));
      spring(stretched, 1);
    },
    [motion, position, stretched],
  );
  useLayoutEffect(() => settle(index), [index, settle]);
  const pan = useMemo(() => {
    const at = (x: number) => tabPosition(x - left.current, width, count, rtl);
    return PanResponder.create({
      onStartShouldSetPanResponderCapture: () => {
        track.current?.measureInWindow((x) => {
          left.current = x;
        });
        return false;
      },
      onMoveShouldSetPanResponderCapture: (_, { dx, dy, numberActiveTouches }) =>
        index >= 0 &&
        count > 1 &&
        width > 0 &&
        numberActiveTouches === 1 &&
        Math.abs(dx) > 7 &&
        Math.abs(dx) > Math.abs(dy) * 1.4,
      onPanResponderGrant: () => {
        if (motion) stretched.setValue(1.075);
      },
      onPanResponderMove: (_, { moveX }) => {
        const value = at(moveX);
        position.setValue(motion ? value : Math.round(value));
      },
      onPanResponderRelease: (_, { moveX }) => {
        const next = Math.round(at(moveX));
        if (next === index) settle(index);
        else callback.current(next);
      },
      onPanResponderTerminate: () => settle(index),
    });
  }, [count, index, motion, position, rtl, settle, stretched, width]);

  return (
    <View
      ref={track}
      {...pan.panHandlers}
      style={styles.track}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
    >
      {index >= 0 && width > 0 && (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.selection,
            { width: width / count, transform: [{ translateX }, { scaleX: stretched }] },
          ]}
        />
      )}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  track: { flex: 1, flexDirection: 'row', alignItems: 'center' },
  selection: {
    position: 'absolute',
    start: 0,
    top: 0,
    bottom: 0,
    backgroundColor: color.highlight,
    borderRadius: 30,
  },
});
