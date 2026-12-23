// Default Metro entry point. Android never loads the Apple native module.
import type { PropsWithChildren } from 'react';
export { Solid as Material } from './Solid';

export function MaterialProvider({ children }: PropsWithChildren) {
  return children;
}

export function useGlass(): boolean {
  return false;
}
