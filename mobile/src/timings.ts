import type { Link } from './protocol.ts';

// Elapsed times only, scoped to one profile on this phone.
export const linkTimings = new WeakMap<Link, Timings>();
type Action =
  | 'Preview'
  | 'Saved device'
  | 'Cached history'
  | 'Cached chat'
  | 'Reconnect'
  | 'Resume check'
  | 'Startup'
  | 'Today'
  | 'Inbox'
  | 'Chat'
  | 'Chat sync'
  | 'Device'
  | 'History preload'
  | 'History'
  | 'Drawer ready'
  | 'Socket open'
  | 'Handshake'
  | 'Receipt'
  | 'First response';

export class Timings {
  private samples: { action: Action; ms: number }[] = [];
  private listeners = new Set<() => void>();

  record(action: Action, start: number) {
    this.samples = [
      { action, ms: Math.round(performance.now() - start) },
      ...this.samples.slice(0, 15),
    ];
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  recent = () => this.samples;
}
