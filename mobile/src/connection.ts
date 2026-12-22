import { openChannel, type ChatSocket, type Request } from './encrypted.ts';
import type { Link } from './protocol.ts';

type Response = { status: number; data: unknown };
type Pending = {
  resolve: (response: Response) => void;
  fail: () => void;
};
type Viewer = {
  id: number;
  socket: ChatSocket;
  finish: (code: number) => void;
};
const connections = new WeakMap<Link, Connection>();

// Only the paired foreground app owns a connection. Invitations use a different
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

class Connection {
  private channel: ChatSocket;
  private next = 1;
  private ready = false;
  private stopped = false;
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
      const abort = () => this.close();
      const cleanup = () => signal.removeEventListener('abort', abort);
      this.pending.set(id, {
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
