// @vitest-environment node
// P3 / X-13: navigation waits at most NAV_TIMEOUT_MS for the network before serving the cached page, the
// request keeps refreshing the cache, navigation preload is used, and OSM tiles / Nominatim never touch the cache.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import vm from 'vm';

const SRC = readFileSync(resolve(__dirname, '../public/sw.js'), 'utf8').replace(/__BUILD_VERSION__/g, 'v1');
const SCOPE = 'https://x.test/tplan/';

type Listener = (e: unknown) => void;

function loadSw() {
  const listeners: Record<string, Listener> = {};
  const store = new Map<string, unknown>();
  const puts: string[] = [];
  const fetchMock = vi.fn();
  const cache = {
    put: async (k: unknown, v: unknown) => {
      const u = typeof k === 'string' ? k : (k as { url: string }).url;
      puts.push(u);
      store.set(u, v);
    },
  };
  vm.runInNewContext(SRC, {
    self: {
      addEventListener: (t: string, fn: Listener) => void (listeners[t] = fn),
      skipWaiting() {},
      clients: { claim() {} },
      location: { href: `${SCOPE}sw.js` },
    },
    caches: {
      open: async () => cache,
      keys: async () => [],
      delete: async () => true,
      match: async (k: string | { url: string }) => store.get(typeof k === 'string' ? k : k.url),
    },
    fetch: fetchMock,
    console,
    URL,
    Promise,
    setTimeout,
    clearTimeout,
  });
  const dispatch = (request: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    let answer: Promise<unknown> | undefined;
    const waits: Promise<unknown>[] = [];
    listeners['fetch']!({
      request: { method: 'GET', headers: new Headers(), ...request },
      respondWith: (p: Promise<unknown>) => (answer = p),
      waitUntil: (p: Promise<unknown>) => void waits.push(p),
      ...extra,
    });
    return { answer, waits };
  };
  return { dispatch, store, puts, fetchMock };
}

const okPage = (tag: string) => ({ ok: true, type: 'basic', tag, clone: () => ({ tag }) });

describe('navigation with a network timeout', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('serves the cached page after 3 s when the network is silent, and still refreshes the cache later', async () => {
    const sw = loadSw();
    sw.store.set(`${SCOPE}tokyo.html`, { tag: 'cached' });
    let finish!: (r: unknown) => void;
    sw.fetchMock.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const { answer, waits } = sw.dispatch({ url: `${SCOPE}tokyo.html`, mode: 'navigate' });
    let settled: unknown;
    void answer!.then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(2900);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toEqual({ tag: 'cached' });
    expect(waits.length).toBe(1); // the worker stays alive for the refresh
    finish(okPage('fresh'));
    await vi.advanceTimersByTimeAsync(0);
    expect(sw.store.get(`${SCOPE}tokyo.html`)).toEqual({ tag: 'fresh' });
  });

  it('a fast network answer wins and no timer fires afterwards', async () => {
    const sw = loadSw();
    sw.store.set(`${SCOPE}tokyo.html`, { tag: 'cached' });
    sw.fetchMock.mockResolvedValueOnce(okPage('fresh'));
    const { answer } = sw.dispatch({ url: `${SCOPE}tokyo.html`, mode: 'navigate' });
    expect(await answer).toMatchObject({ tag: 'fresh' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('with nothing cached for the page, a slow network is waited for (no early fallback to another page)', async () => {
    const sw = loadSw();
    sw.store.set(`${SCOPE}index.html`, { tag: 'landing' });
    let finish!: (r: unknown) => void;
    sw.fetchMock.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const { answer } = sw.dispatch({ url: `${SCOPE}recover.html`, mode: 'navigate' });
    let settled: unknown;
    void answer!.then((r) => (settled = r));
    await vi.advanceTimersByTimeAsync(10000);
    expect(settled).toBeUndefined();
    finish(okPage('recover'));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toMatchObject({ tag: 'recover' });
  });

  it('uses the navigation preload response instead of a second fetch', async () => {
    const sw = loadSw();
    const { answer } = sw.dispatch(
      { url: `${SCOPE}dashboard.html`, mode: 'navigate' },
      { preloadResponse: Promise.resolve(okPage('preloaded')) },
    );
    expect(await answer).toMatchObject({ tag: 'preloaded' });
    expect(sw.fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to fetch when the preload resolved to nothing', async () => {
    const sw = loadSw();
    sw.fetchMock.mockResolvedValueOnce(okPage('net'));
    const { answer } = sw.dispatch(
      { url: `${SCOPE}dashboard.html`, mode: 'navigate' },
      { preloadResponse: Promise.resolve(undefined) },
    );
    expect(await answer).toMatchObject({ tag: 'net' });
  });
});

describe('the silent check-sso document never falls back to the app shell', () => {
  it('offline and never cached: the navigation fails instead of answering with index.html', async () => {
    const sw = loadSw();
    sw.store.set('./index.html', { tag: 'landing' });
    sw.fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    const { answer } = sw.dispatch({ url: `${SCOPE}silent-check-sso.html#state=a&code=b`, mode: 'navigate' });
    await expect(answer).rejects.toThrow(/offline/);
  });

  it('any iframe navigation gets the same treatment', async () => {
    const sw = loadSw();
    sw.store.set('./index.html', { tag: 'landing' });
    sw.fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    const { answer } = sw.dispatch({ url: `${SCOPE}other.html`, mode: 'navigate', destination: 'iframe' });
    await expect(answer).rejects.toThrow(/offline/);
  });

  it('a cached copy of it is still served offline, and ordinary pages keep the landing fallback', async () => {
    const sw = loadSw();
    sw.store.set('./index.html', { tag: 'landing' });
    sw.store.set('./index.html', { tag: 'landing' }); // the worker looks the shell up by its relative key
    sw.store.set(`${SCOPE}silent-check-sso.html`, { tag: 'silent' });
    sw.fetchMock.mockRejectedValue(new TypeError('offline'));
    expect(await sw.dispatch({ url: `${SCOPE}silent-check-sso.html#x`, mode: 'navigate' }).answer).toEqual({ tag: 'silent' });
    expect(await sw.dispatch({ url: `${SCOPE}recover.html`, mode: 'navigate' }).answer).toEqual({ tag: 'landing' });
  });
});

describe('map tiles and geocoder stay out of the cache', () => {
  it.each([
    'https://tile.openstreetmap.org/12/3637/1612.png',
    'https://a.tile.openstreetmap.org/12/3637/1612.png',
    'https://nominatim.openstreetmap.org/search?q=Tokyo&format=json',
    'https://api.open-meteo.com/v1/forecast?latitude=35',
  ])('does not intercept %s', (url) => {
    const sw = loadSw();
    const { answer } = sw.dispatch({ url, mode: 'cors' });
    expect(answer).toBeUndefined();
    expect(sw.puts).toEqual([]);
  });

  it('never stores a cross-origin (opaque) image response', async () => {
    const sw = loadSw();
    sw.fetchMock.mockResolvedValueOnce({ ok: true, type: 'cors', clone: () => ({}) });
    const { answer } = sw.dispatch({ url: 'https://example.org/pic.png', mode: 'no-cors' });
    await answer;
    await vi.waitFor(() => expect(sw.puts).toEqual([]));
  });
});
