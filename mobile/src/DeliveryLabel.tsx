import React from 'react';
import { Text, View } from 'react-native';
import { Check, CircleX, Clock3, TriangleAlert } from 'lucide-react-native';
import type { DeliveryState } from './protocol';
import { S, color } from './ui';

const states = {
  sending: { Icon: Clock3, label: 'Sending', ink: color.muted },
  sent: { Icon: Check, label: 'Sent', ink: color.green },
  failed: { Icon: CircleX, label: 'Failed', ink: color.danger },
  unconfirmed: { Icon: TriangleAlert, label: 'Unconfirmed', ink: color.warning },
};

export function DeliveryLabel({ state }: { state: DeliveryState }) {
  const { Icon, label, ink } = states[state];
  return (
    <View
      accessible
      accessibilityLabel={state === 'sent' ? 'Sent. Accepted by your computer.' : label}
      accessibilityLiveRegion="polite"
      style={[S.row, { gap: 4, minHeight: 28 }]}
    >
      <Icon size={14} color={ink} />
      <Text style={{ color: state === 'sent' ? color.muted : ink, fontSize: 12 }}>{label}</Text>
    </View>
  );
}
