// Keep the viewer and encrypted stream during brief trips to other apps.
// The OS may suspend JS timers, so check the deadline on return as well.
export const backgroundGrace = 5 * 60_000;
type State = { foreground: boolean; retained: boolean; generation: number };

export class AppActivity {
  private state: State;
  private left?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();

  constructor(initial?: string | null) {
    const foreground = initial !== 'background';
    this.state = { foreground, retained: foreground, generation: 0 };
  }

  snapshot = () => this.state;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private publish(state: State) {
    this.state = state;
    for (const fn of this.listeners) fn();
  }

  private release = () => {
    if (this.state.foreground || !this.state.retained) return;
    this.publish({ foreground: false, retained: false, generation: this.state.generation + 1 });
  };

  // Inactive can just mean Notification Center or a native sheet. Only a
  // real background event starts a deadline. Repeated events can't extend it.
  change(next: string, now = Date.now()): number | undefined {
    if (next === 'background' && this.state.foreground) {
      this.left = now;
      this.timer = setTimeout(this.release, backgroundGrace);
      this.publish({ ...this.state, foreground: false });
    } else if (next === 'active' && !this.state.foreground) {
      clearTimeout(this.timer);
      const elapsed = this.left === undefined ? backgroundGrace : now - this.left;
      if (elapsed < 0 || elapsed >= backgroundGrace) this.release();
      const { retained, generation } = this.state;
      this.publish({ foreground: true, retained: true, generation });
      if (retained) return elapsed;
    }
  }

  dispose() {
    clearTimeout(this.timer);
    this.listeners.clear();
  }
}
