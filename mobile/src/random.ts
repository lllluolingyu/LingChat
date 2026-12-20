// Load before sodium-javascript chooses a platform random source. Use
// Expo's native getRandomValues even when running in development mode.
import { getRandomValues } from 'expo-crypto';

if (!globalThis.crypto)
  Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues } });
else if (!globalThis.crypto.getRandomValues)
  Object.assign(globalThis.crypto, { getRandomValues });
