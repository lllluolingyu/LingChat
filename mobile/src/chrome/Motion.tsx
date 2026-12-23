import React, { type PropsWithChildren } from 'react';
import { View } from 'react-native';
import { S } from '../ui';

export function PageFrame({ children }: PropsWithChildren<{ id: string }>) {
  return <View style={S.flex}>{children}</View>;
}

export function Selection(_props: { index: number; width: number }) {
  return null;
}
