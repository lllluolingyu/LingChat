export const freshness = {
  today: 10 * 60_000,
  inbox: 30_000,
  history: 5 * 60_000,
  device: 24 * 3600_000,
};

type Panel = 'today' | 'device' | 'inbox';
// The initial bootstrap verifies the cached profile regardless of navigation.
// On resume, a chat hello or a due panel read can also verify identity.
export function panelRead(
  page: Panel | 'chat',
  known: boolean,
  fresh: boolean,
  reconnect: boolean,
  inboxDue: boolean,
): Panel | undefined {
  if (!known) return 'today';
  if (page === 'chat') return;
  if (!fresh) return page;
  if (reconnect) return inboxDue ? 'inbox' : 'device';
}

// One slot per read-only resource in the current device/profile. Expiry only
// affects network reads. Keep the last good view during a silent refresh.
export class ReadSlot<T> {
  value?: T;
  private until = 0;
  private pending?: Promise<T | undefined>;

  private readonly ttl: number;
  constructor(ttlMs: number) {
    this.ttl = ttlMs;
  }

  // Wall time includes device sleep. A backwards clock change forces validation.
  remaining(now = Date.now()) {
    const ms = this.until - now;
    return this.value !== undefined && ms > 0 && ms <= this.ttl ? ms : 0;
  }

  fresh() {
    return this.remaining() > 0;
  }

  get loading() {
    return !!this.pending;
  }

  expire() {
    this.until = 0;
  }

  invalidate() {
    this.expire();
    this.cancel();
  }

  cancel() {
    this.pending = undefined;
  }

  save(value: T) {
    this.pending = undefined;
    this.value = value;
    this.until = Date.now() + this.ttl;
  }

  read(load: () => Promise<T>, force = false): Promise<T | undefined> {
    if (this.pending) return this.pending;
    if (!force && this.fresh()) return Promise.resolve(this.value);
    const job: Promise<T | undefined> = load().then(
      (value) => {
        if (this.pending !== job) return undefined;
        this.save(value);
        return value;
      },
      (error) => {
        if (this.pending !== job) return undefined;
        this.pending = undefined;
        throw error;
      },
    );
    this.pending = job;
    return job;
  }
}
