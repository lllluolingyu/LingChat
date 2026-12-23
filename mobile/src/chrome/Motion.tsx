import React, { type PropsWithChildren } from 'react';
import { View } from 'react-native';
import { S } from '../ui';

export function PageFrame({ children }: PropsWithChildren<{ id: string }>) {
  return <View style={S.flex}>{children}</View>;
}

export function TabTrack({
  children,
}: PropsWithChildren<{
  index: number;
  count: number;
  select: (i: number) => void;
}>) {
  return <View style={[S.row, S.flex, { gap: 0 }]}>{children}</View>;
}
