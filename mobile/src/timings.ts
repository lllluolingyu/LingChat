// Elapsed times only, kept for the lifetime of this profile on this phone.
type Action = 'Preview' | 'Startup' | 'Today' | 'Inbox' | 'Chat' | 'Chat sync';
export class Timings {
  private samples: { action: Action; ms: number }[] = [];

  record(action: Action, start: number) {
    this.samples.unshift({ action, ms: Math.round(performance.now() - start) });
    this.samples.length = Math.min(this.samples.length, 12);
  }

  recent() {
    return this.samples.slice();
  }
}
