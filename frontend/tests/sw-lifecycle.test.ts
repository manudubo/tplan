// @vitest-environment node
// IR-01: activation may only retire this app's own old caches (CacheStorage is shared
// by every project on the same origin). IR-02: a build whose JS/CSS chunks could not be
// cached at all must not install, so the previous complete worker stays in charge.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import vm from 'vm';

const RAW = readFileSync(resolve(__dirname, '../public/sw.js'), 'utf8');
const SCOPE = 'https://x.test/tplan/';

function load(opts: { assets?: string[]; failing?: string[]; existing?: string[]; registration?: unknown } = {}) {
  const src = RAW.replace(/__BUILD_VERSION__/g, 'new').replace('[] /* __BUILD_ASSETS__ */', JSON.stringify(opts.assets ?? []));
  const listeners: Record<string, (e: unknown) => void> = {};
  const failing = new Set((opts.failing ?? []).map((u) => new URL(u, SCOPE).href));
  const deleted: string[] = [];
  const skipWaiting = vi.fn();
  const claim = vi.fn();
  const fetchFor = async (k: string | { url: string }) => {
    const u = new URL(typeof k === 'string' ? k : k.url, SCOPE).href;
    if (failing.has(u)) throw new TypeError(`404 ${u}`);
  };
  const cache = {
    add: fetchFor,
    addAll: async (ks: string[]) => void (await Promise.all(ks.map(fetchFor))),
    put: async () => undefined,
  };
  vm.runInNewContext(src, {
    self: { addEventListener: (t: string, fn: (e: unknown) => void) => void (listeners[t] = fn), skipWaiting, clients: { claim }, registration: opts.registration },
    caches: {
      open: async () => cache,
      keys: async () => opts.existing ?? [],
      delete: async (k: string) => void deleted.push(k),
      match: async () => undefined,
    },
    fetch: vi.fn(),
    console: { ...console, warn: vi.fn() },
    URL,
    Promise,
  });
  const run = async (type: 'install' | 'activate') => {
    let p: Promise<unknown> = Promise.resolve();
    listeners[type]!({ waitUntil: (x: Promise<unknown>) => (p = x) });
    return p;
  };
  return { run, deleted, skipWaiting, claim };
}

describe('activate (IR-01)', () => {
  it('removes old tplan-* caches but never another app\'s cache', async () => {
    const sw = load({ existing: ['other-app-cache', 'tplan-older', 'tplan-old', 'tplan-new', 'workbox-precache-v2'] });
    await sw.run('activate');
    expect(sw.deleted).toEqual(['tplan-older']);
    expect(sw.claim).toHaveBeenCalledTimes(1);
  });

  it('also retires caches written under the pre-rename japan-trip- prefix', async () => {
    const sw = load({ existing: ['japan-trip-ancient', 'japan-trip-old', 'tplan-new', 'other-app-cache'] });
    await sw.run('activate');
    // the newest older cache (here a legacy one) is kept one more round, the rest go
    expect(sw.deleted).toEqual(['japan-trip-ancient']);
  });

  it('never deletes the trip cover store, which shares the tplan- prefix', async () => {
    const sw = load({ existing: ['tplan-covers-v1', 'tplan-older', 'tplan-old', 'tplan-new'] });
    await sw.run('activate');
    expect(sw.deleted).toEqual(['tplan-older']);
  });

  it('keeps the immediately previous version one more round (open tabs may still need its lazy chunks)', async () => {
    const sw = load({ existing: ['tplan-old', 'tplan-new'] });
    await sw.run('activate');
    expect(sw.deleted).toEqual([]);
  });

  it('a cache created after the current one is not a previous version and is purged', async () => {
    const sw = load({ existing: ['tplan-a', 'tplan-new', 'tplan-z'] });
    await sw.run('activate');
    expect(sw.deleted).toEqual(['tplan-z']);
  });

  it('enables navigation preload when the browser has it, and tolerates a failing enable()', async () => {
    const enable = vi.fn(async () => { throw new Error('nope'); });
    const sw = load({ existing: [], registration: { navigationPreload: { enable } } });
    await sw.run('activate');
    expect(enable).toHaveBeenCalledTimes(1);
    expect(sw.claim).toHaveBeenCalledTimes(1);
  });

  it('a cache that merely contains the prefix is not ours', async () => {
    const sw = load({ existing: ['my-tplan-notes'] });
    await sw.run('activate');
    expect(sw.deleted).toEqual([]);
  });
});

describe('install (IR-02)', () => {
  const assets = ['./assets/main-a.js', './assets/main-a.css'];

  it('fails when the build lists chunks and none could be cached; does not skipWaiting', async () => {
    const sw = load({ assets, failing: assets });
    await expect(sw.run('install')).rejects.toThrow(/none of the 2 build assets/);
    expect(sw.skipWaiting).not.toHaveBeenCalled();
  });

  it('installs and skips waiting when at least one chunk was cached', async () => {
    const sw = load({ assets, failing: [assets[0]!] });
    await sw.run('install');
    expect(sw.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('an unstamped build (no chunk list, dev/test) still installs', async () => {
    const sw = load();
    await sw.run('install');
    expect(sw.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('a failing core shell still fails the install without skipWaiting', async () => {
    const sw = load({ failing: ['./index.html'] });
    await expect(sw.run('install')).rejects.toThrow();
    expect(sw.skipWaiting).not.toHaveBeenCalled();
  });
});
