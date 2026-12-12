// @vitest-environment node
// Authenticated API responses are per-user: the service worker must stay out of any
// request that carries an Authorization header, even when the API is same-origin
// (a 'basic' response would otherwise be cached and served to the next user).
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import vm from 'vm';

const SRC = readFileSync(resolve(__dirname, '../public/sw.js'), 'utf8').replace(/__BUILD_VERSION__/g, 'v1');
const SCOPE = 'https://x.test/tplan/';

function loadSw() {
  const listeners: Record<string, (e: unknown) => void> = {};
  const puts: string[] = [];
  const cache = { put: async (k: unknown) => void puts.push(String(typeof k === 'string' ? k : (k as { url: string }).url)) };
  const fetchMock = vi.fn(async () => ({ ok: true, type: 'basic', clone: () => ({}) }));
  vm.runInNewContext(SRC, {
    self: {
      addEventListener: (t: string, fn: (e: unknown) => void) => void (listeners[t] = fn),
      skipWaiting() {},
      clients: { claim() {} },
      location: { href: `${SCOPE}sw.js` },
    },
    caches: { open: async () => cache, match: async () => undefined, keys: async () => [], delete: async () => true },
    fetch: fetchMock,
    console,
    URL,
    Promise,
  });
  const dispatch = async (url: string, headers: Record<string, string>) => {
    const respondWith = vi.fn();
    listeners['fetch']!({ request: { url, method: 'GET', mode: 'cors', headers: new Headers(headers) }, respondWith });
    await Promise.all(respondWith.mock.calls.map((c) => c[0]));
    await new Promise((r) => setTimeout(r, 0));
    return { respondWith, puts };
  };
  return { dispatch, fetchMock };
}

describe('service worker and credentialed requests', () => {
  it('does not intercept or cache a same-origin GET that carries Authorization', async () => {
    const sw = loadSw();
    const { respondWith, puts } = await sw.dispatch(`${SCOPE}api/trips`, { Authorization: 'Bearer abc' });
    expect(respondWith).not.toHaveBeenCalled();
    expect(puts).toEqual([]);
  });

  it('still handles an ordinary same-origin asset request', async () => {
    const sw = loadSw();
    const { respondWith, puts } = await sw.dispatch(`${SCOPE}assets/app.js`, {});
    expect(respondWith).toHaveBeenCalledTimes(1);
    expect(puts).toEqual([`${SCOPE}assets/app.js`]);
  });
});
