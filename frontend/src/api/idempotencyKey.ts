/**
 * A fresh `Idempotency-Key` for a create that may be sent more than once (WP-11, FP-03). Made when the change is
 * queued, never when it is sent, so every retry of the same change carries the same key.
 */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  // Old WebViews: 128 random bits as hex is as unique as a UUID for this purpose (8 to 128 characters of [A-Za-z0-9_-]).
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
