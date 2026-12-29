import { fetch } from 'expo/fetch';
import * as SecureStore from 'expo-secure-store';
import { api, validLink, channelTarget, relayTarget, type Link } from './protocol';
import { updatePreview } from './preview';
import { connection } from './connection';
import { migrateSavedLink } from './hybrid';
import { encryptedRequest } from './encrypted';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export async function request<T>(
  link: Link,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  if (!validLink(link)) throw new Error('Invalid device credential.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = channelTarget(link.origin)
      ? path === '/claim' || path === '/exchange' || method === 'DELETE'
        ? await encryptedRequest(link, { path, method, body }, controller.signal)
        : await connection(link).request({ path, method, body }, controller.signal)
      : await fetch(link.origin + api + path, {
          method,
          signal: controller.signal,
          redirect: 'error',
          credentials: 'omit',
          headers: {
            Authorization: 'Bearer ' + link.token,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        });
    if (response.status < 200 || response.status >= 300)
      throw new ApiError(
        response.status,
        (
          {
            401: 'Device access expired or was revoked.',
            403: 'Use the HTTPS address configured on your computer.',
            404: 'This feature is unavailable on this server.',
            409: 'The server is busy or the requested data is unavailable.',
            410: 'Pairing expired, was declined, or was already completed. Start again.',
          } as Record<number, string>
        )[response.status] ?? 'LingChat could not complete your request.',
      );
    return ('data' in response ? response.data : await response.json()) as T;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (relayTarget(link.origin))
      throw new Error(
        'Cannot reach your computer. Check its relay status in Devices and your internet connection.',
      );
    throw new Error(
      channelTarget(link.origin)
        ? 'Cannot connect securely. Check Wi-Fi or Tailscale, the computer address and LingChat.'
        : 'Cannot reach LingChat. Check your private network, HTTPS certificate and server.',
    );
  } finally {
    clearTimeout(timer);
  }
}
const slot = 'lingchat.mobile.v1';
const options = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};
export async function loadLink(): Promise<Link | null> {
  const raw = await SecureStore.getItemAsync(slot);
  if (!raw) return null;
  const parsed = JSON.parse(raw);
  if (!validLink(parsed)) throw new Error('Invalid saved connection');
  migrateSavedLink(parsed, (updated) => {
    // One-time atomic update before credentials leave this phone. A delayed
    // handshake must never bring back a removed or replaced credential.
    if (SecureStore.getItem(slot) !== raw) throw new Error('Saved link changed');
    SecureStore.setItem(slot, JSON.stringify(updated), options);
  });
  return parsed;
}
export const saveLink = (link: Link) =>
  SecureStore.setItemAsync(slot, JSON.stringify(link), options);
export async function clearLink() {
  await SecureStore.deleteItemAsync(slot);
  await updatePreview();
}
