type ReductionSettings = {
  isReduceTransparencyEnabled(): Promise<boolean>;
  isReduceMotionEnabled(): Promise<boolean>;
  addEventListener(
    name: 'reduceTransparencyChanged' | 'reduceMotionChanged',
    listener: (reduced: boolean) => void,
  ): { remove(): void };
};

// The initial settings read can complete after a change or after unmount.
// Leave effects off until the first successful read or notification.
export function observeReduction(
  settings: ReductionSettings,
  kind: 'motion' | 'transparency',
  setEnabled: (enabled: boolean) => void,
) {
  let pending = true;
  const motion = kind === 'motion';
  const subscription = settings.addEventListener(
    motion ? 'reduceMotionChanged' : 'reduceTransparencyChanged',
    (reduced) => {
      pending = false;
      setEnabled(!reduced);
    },
  );
  const initial = motion
    ? settings.isReduceMotionEnabled()
    : settings.isReduceTransparencyEnabled();
  void initial.then(
    (reduced) => {
      if (pending) setEnabled(!reduced);
    },
    () => {}, // A later notification can still enable the effect.
  );
  return () => {
    pending = false;
    subscription.remove();
  };
}
