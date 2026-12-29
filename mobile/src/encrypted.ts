import { handshake } from './hybrid.ts';
import type Cipher from 'noise-handshake/cipher.js';
import { api, channelTarget, validLink, type Link } from './protocol.ts';
import { linkTimings } from './timings.ts';

// Mirrors lingchat/encrypted.py. The outer socket is untrusted. Never place a token,
// session ID, or invitation in the URL, headers, or initial handshake message.
const CHUNK = 60000;
const LIMIT = 16 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type Request = {
  path: string;
  method: string;
  session?: string | null;
  body?: unknown;
};
export type ChatSocket = Pick<
  WebSocket,
  'onmessage' | 'onclose' | 'onerror' | 'readyState' | 'close' | 'send'
> & { sendFrame?: (frame: object) => void };

export function encryptedSocket(link: Link, request: Request): ChatSocket {
  return openChannel(link, (channel) =>
    channel.send(JSON.stringify({ ...request, token: link.token })),
  );
}

export function openChannel(link: Link, ready: (channel: ChatSocket) => void): ChatSocket {
  const target = channelTarget(link.origin);
  if (!target || !validLink(link)) throw new Error('Invalid connection.');
  let pending: ReturnType<typeof handshake> | undefined = handshake(link);
  let rx: Cipher | undefined;
  let tx: Cipher | undefined;
  let chunks: Uint8Array[] = [];
  let total = 0;
  const timings = linkTimings.get(link);
  const started = performance.now();
  let opened = started;
  const ws = new WebSocket(
    'route' in target
      ? 'wss://' + target.address + '/relay/v1'
      : 'ws://' + target.address + api + '/wifi',
  );
  ws.binaryType = 'arraybuffer';
  let stopped = false;
  const close = () => {
    stopped = true;
    pending?.clear();
    pending = undefined;
    ws.close();
  };
  const channel: ChatSocket = {
    get readyState() {
      return tx ? ws.readyState : WebSocket.CONNECTING;
    },
    close,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(text) {
      if (stopped || !tx || typeof text !== 'string') throw new Error('Disconnected');
      const data = encoder.encode(text);
      if (data.length > LIMIT || !data.length) throw new Error('Invalid message size');
      try {
        for (let i = 0; i < data.length; i += CHUNK) {
          const part = data.subarray(i, i + CHUNK);
          const record = new Uint8Array(part.length + 1);
          record[0] = Number(i + CHUNK >= data.length);
          record.set(part, 1);
          ws.send(tx.encrypt(record));
        }
      } catch (e) {
        close();
        throw e;
      }
    },
  };
  ws.onopen = () => {
    try {
      if (stopped) return;
      opened = performance.now();
      timings?.record('Socket open', started);
      if ('route' in target) ws.send('join ' + target.route);
      ws.send(pending!.hello());
    } catch {
      close();
    }
  };
  ws.onerror = (event) => channel.onerror?.call(ws, event);
  ws.onclose = (event) => {
    stopped = true;
    pending?.clear();
    pending = undefined;
    // Transport close codes are unauthenticated. Chat checks /me before
    // dropping a saved link.
    channel.onclose?.call(ws, { ...event, code: 1006 });
  };
  ws.onmessage = (event) => {
    if (stopped) return;
    try {
      if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > 65535)
        throw new Error();
      const data = new Uint8Array(event.data);
      if (!rx) {
        const keys = pending!.receive(data);
        if (!keys) return;
        pending = undefined;
        ws.send(keys.reply);
        rx = keys.rx;
        tx = keys.tx;
        timings?.record('Handshake', opened);
        ready(channel);
        return;
      }
      const record = rx.decrypt(data);
      if (
        record.length < 2 ||
        record.length > CHUNK + 1 ||
        record[0] > 1 ||
        (!record[0] && record.length !== CHUNK + 1)
      )
        throw new Error();
      total += record.length - 1;
      if (total > LIMIT) throw new Error();
      chunks.push(record.subarray(1));
      if (!record[0]) return;
      const payload = new Uint8Array(total);
      let pos = 0;
      for (const chunk of chunks) {
        payload.set(chunk, pos);
        pos += chunk.length;
      }
      chunks = [];
      total = 0;
      channel.onmessage?.call(ws, { ...event, data: decoder.decode(payload) });
    } catch {
      close();
    }
  };
  return channel;
}

export function encryptedRequest(link: Link, request: Request, signal: AbortSignal) {
  return new Promise<{ status: number; data: unknown }>((resolve, reject) => {
    const socket = encryptedSocket(link, request);
    const abort = () => {
      reject(new Error('Private connection failed.'));
      socket.close();
    };
    signal.addEventListener('abort', abort, { once: true });
    socket.onmessage = ({ data }) => {
      resolve(JSON.parse(data));
      socket.close();
    };
    socket.onerror = abort;
    socket.onclose = () => {
      signal.removeEventListener('abort', abort);
      reject(new Error('Private connection closed.'));
    };
  });
}
