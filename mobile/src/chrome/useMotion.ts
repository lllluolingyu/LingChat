import { useEffect, useState } from 'react';
import { AccessibilityInfo } from 'react-native';
import { observeReduction } from './accessibility';

export function useMotion() {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => observeReduction(AccessibilityInfo, 'motion', setEnabled), []);
  return enabled;
}
