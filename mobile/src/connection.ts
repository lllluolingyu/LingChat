import { openChannel, type ChatSocket, type Request } from './encrypted.ts';
import { channelTarget, type Link, type Me } from './protocol.ts';
import { linkTimings } from './timings.ts';

type Response = { status: number; data: unknown };
type Pending = {
  read: boolean;
  resolve: (response: Response) => void;
  fail: () => void;
};
type Viewer = {
  id: number;
  socket: ChatSocket;
  finish: (code: number) => void;
};
const connections = new WeakMap<Link, Connection>();

// Only the paired app owns a connection. Invitations use a different
// credential and stay on their dedicated one-shot channel.
export function connection(link: Link): Connection {
  let current = connections.get(link);
  if (!current) {
    current = new Connection(link);
    connections.set(link, current);
  }
  return current;
}
export function disconnect(link: Link) {
  connections.get(link)?.close();
}

export function pauseConnection(link: Link) {
  connections.get(link)?.stopProbe();
}

// A socket can still appear open after the phone changed networks. Check
// only the retained encrypted channel. Never create a connection for a probe.
export function resumeConnection(link: Link, elapsed: number, check: (me?: Me) => void) {
  if (!channelTarget(link.origin)) return true;
  const current = connections.get(link);
  if (!current) return false;
  if (elapsed >= 3000) current.probe(check);
  return true;
}

class Connection {
  private channel: ChatSocket;
  private next = 1;
  private ready = false;
  private stopped = false;
  private received = 0;
  private probeController?: AbortController;
  private pending = new Map<number, Pending>();
  private queue = new Map<number, Request>();
  private viewer?: Viewer;
  private link: Link;

  constructor(link: Link) {
    this.link = link;
    this.channel = openChannel(link, () => {
      if (this.stopped) return;
      this.ready = true;
      for (const [id, request] of this.queue) this.start(id, request);
      this.queue.clear();
    });
    this.channel.onmessage = (event) => {
      if (this.stopped) return;
      const message = JSON.parse(event.data);
      this.received++;
      const { id } = message;
      const pending = this.pending.get(id);
      if (pending && typeof message.status === 'number') {
        this.pending.delete(id);
        pending.resolve(message);
      } else if (this.viewer?.id === id) {
        const viewer = this.viewer;
        if (!viewer) return;
        if (message.frame) {
          viewer.socket.onmessage?.call(viewer.socket as WebSocket, {
            ...event,
            data: JSON.stringify(message.frame),
          });
        } else if (typeof message.closed === 'number') {
          viewer.finish(message.closed);
        }
      }
    };
    this.channel.onclose = this.channel.onerror = () => this.close();
  }

  stopProbe() {
    this.probeController?.abort();
    this.probeController = undefined;
  }

  probe(check: (me?: Me) => void) {
    if (!this.ready || this.stopped || this.pending.size) return;
    const controller = new AbortController();
    this.probeController = controller;
    const before = this.received;
    const start = performance.now();
    const timer = setTimeout(() => {
      // An Inbox poll can also be due on resume. Two stalled reads must
      // not mask a dead socket, but protect writes and active streams.
      if (this.probeController !== controller || this.stopped) return;
      if (this.received === before && [...this.pending.values()].every((p) => p.read))
        this.close();
      else controller.abort();
    }, 5000);
    void this.request({ method: 'GET', path: '/me' }, controller.signal)
      .then(
        (response) => {
          if (this.stopped) return;
          linkTimings.get(this.link)?.record('Resume check', start);
          if (response.status === 401) check();
          else if (response.status === 200 && response.data) check(response.data as Me);
        },
        () => {},
      )
      .finally(() => {
        clearTimeout(timer);
        if (this.probeController === controller) this.probeController = undefined;
      });
  }

  private start(id: number, request: Request) {
    if (!this.ready) {
      this.queue.set(id, request);
      return;
    }
    // The server binds this stream to the first device token. Never replay
    // queued or in-flight operations onto a replacement connection.
    this.channel.send(JSON.stringify({ ...request, id, mux: 1, token: this.link.token }));
  }

  request(request: Request, signal: AbortSignal): Promise<Response> {
    return new Promise((resolve, reject) => {
      if (this.stopped || signal.aborted || this.pending.size >= 12) {
        reject(Error('Connection unavailable'));
        return;
      }
      const id = this.next++;
      const abort = () => {
        // A late read has its own id. Drop its reply without disconnecting a
        // live chat or other requests. A stalled, unused channel can retire.
        if (
          request.method !== 'GET' ||
          (signal !== this.probeController?.signal && !this.viewer && this.pending.size === 1)
        ) {
          this.close();
          return;
        }
        const pending = this.pending.get(id);
        this.pending.delete(id);
        this.queue.delete(id);
        pending?.fail();
      };
      const cleanup = () => signal.removeEventListener('abort', abort);
      this.pending.set(id, {
        read: request.method === 'GET',
        resolve: (response) => {
          cleanup();
          resolve(response);
        },
        fail: () => {
          cleanup();
          reject(Error('Connection closed'));
        },
      });
      signal.addEventListener('abort', abort, { once: true });
      try {
        this.start(id, request);
      } catch {
        this.close();
      }
    });
  }

  chat(session: string | null, cursor?: string): ChatSocket {
    this.viewer?.socket.close();
    const id = this.next++;
    const host = this;
    let closed = false;
    const finish = (code: number) => {
      if (closed) return;
      closed = true;
      if (host.viewer?.id === id) host.viewer = undefined;
      socket.onclose?.call(socket as WebSocket, { code } as CloseEvent);
    };
    // Avoid parsing and re-encoding a second copy of a multi-megabyte upload.
    const sendFrame = (frame: object) => {
      if (closed) throw Error('Chat closed');
      host.channel.send(JSON.stringify({ id, frame }));
    };
    const socket: ChatSocket = {
      get readyState() {
        if (closed) return WebSocket.CLOSED;
        return host.channel.readyState;
      },
      onmessage: null,
      onerror: null,
      onclose: null,
      sendFrame,
      send(text) {
        if (closed || typeof text !== 'string') throw Error('Chat closed');
        sendFrame(JSON.parse(text));
      },
      close() {
        if (closed) return;
        if (!host.queue.delete(id) && !host.stopped) {
          try {
            host.channel.send(JSON.stringify({ id, detach: true }));
          } catch {
            host.close();
          }
        }
        finish(1000);
      },
    };
    this.viewer = { id, socket, finish };
    const request = { method: 'WS', path: '/ws', session, cursor };
    try {
      this.start(id, request);
    } catch {
      Promise.resolve().then(() => this.close());
    }
    return socket;
  }

  close() {
    if (this.stopped) return;
    this.stopped = true;
    if (connections.get(this.link) === this) connections.delete(this.link);
    this.queue.clear();
    for (const pending of this.pending.values()) pending.fail();
    this.pending.clear();
    this.viewer?.finish(1006);
    this.channel.close();
  }
}
