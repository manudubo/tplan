// @vitest-environment node
// "Save for the trip" and the service worker (WP-10): the worker caches its own stamped list ON REQUEST ONLY, never at
// install, never a URL the page names, and nothing of the trip or the token ever reaches it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import vm from 'vm';
import { askWorkerForTripFiles, SAVE_FILES_MESSAGE } from '@/modules/offlineTrip/files';
import { saveAssets, swVersionPlugin } from '../build/swVersionPlugin';

const RAW = readFileSync(resolve(__dirname, '../public/sw.js'), 'utf8');
const SCOPE = 'https://x.test/tplan/';

interface Harness {
  installed: string[];
  stored: Map<string, string>;
  message: (data: unknown, port?: { postMessage: (v: unknown) => void }) => Promise<void>;
  install: () => Promise<void>;
  fetched: string[];
}

function load(save: string[], tier1: string[] = [], failing: string[] = [], precached: string[] = []): Harness {
  const src = RAW.replace(/__BUILD_VERSION__/g, 'v1')
    .replace('[] /* __BUILD_ASSETS__ */', JSON.stringify(tier1))
    .replace('[] /* __SAVE_ASSETS__ */', JSON.stringify(save));
  const listeners: Record<string, (e: unknown) => void> = {};
  const stored = new Map<string, string>(precached.map((u) => [new URL(u, SCOPE).href, 'p'.repeat(10)]));
  const installed: string[] = [];
  const fetched: string[] = [];
  const failSet = new Set(failing.map((u) => new URL(u, SCOPE).href));
  const keyOf = (k: string | { url: string }): string => new URL(typeof k === 'string' ? k : k.url, SCOPE).href;
  const response = (body: string) => ({ clone: () => ({ arrayBuffer: async () => new TextEncoder().encode(body).buffer }) });
  const cache = {
    add: async (k: string) => {
      const href = keyOf(k);
      fetched.push(href);
      if (failSet.has(href)) throw new TypeError('404');
      installed.push(href);
      stored.set(href, `body of ${href}`.padEnd(100, 'x'));
    },
    addAll: async (ks: string[]) => { for (const k of ks) await cache.add(k); },
    match: async (k: string) => (stored.has(keyOf(k)) ? response(stored.get(keyOf(k))!) : undefined),
    put: async () => undefined,
  };
  vm.runInNewContext(src, {
    self: { addEventListener: (t: string, fn: (e: unknown) => void) => void (listeners[t] = fn), skipWaiting() {}, clients: { claim() {} }, location: { href: `${SCOPE}sw.js` } },
    caches: { open: async () => cache, keys: async () => [], delete: async () => true, match: async () => undefined },
    fetch: vi.fn(),
    console: { ...console, warn: vi.fn() },
    URL,
    TextEncoder,
    Promise,
    setTimeout,
    clearTimeout,
  });
  return {
    installed,
    stored,
    fetched,
    install: async () => {
      let p: Promise<unknown> = Promise.resolve();
      listeners['install']!({ waitUntil: (x: Promise<unknown>) => (p = x) });
      await p;
    },
    message: async (data, port) => {
      let p: Promise<unknown> = Promise.resolve();
      listeners['message']!({ data, ports: port ? [port] : [], waitUntil: (x: Promise<unknown>) => (p = x) });
      await p;
    },
  };
}

describe('the worker caches the trip files only when asked', () => {
  const SAVE = ['./assets/trip-a.js', './assets/trip-b.css', './assets/lazy-c.js'];

  it('the install does not touch the save list (the precache stays under its decision)', async () => {
    const sw = load(SAVE, ['./', './index.html', './manifest.json']);
    await sw.install();
    for (const url of SAVE) expect(sw.fetched).not.toContain(new URL(url, SCOPE).href);
  });

  it('on the message it fetches what is missing, reports the stored size and answers on the page\'s port', async () => {
    const sw = load(SAVE, [], [], ['./assets/trip-a.js']);
    const reply = vi.fn();
    await sw.message({ type: SAVE_FILES_MESSAGE }, { postMessage: reply });
    expect(sw.fetched.sort()).toEqual(['./assets/lazy-c.js', './assets/trip-b.css'].map((u) => new URL(u, SCOPE).href).sort()); // trip-a was cached already
    expect(reply).toHaveBeenCalledTimes(SAVE.length + 1); // one progress note per file, then the answer
    const result = reply.mock.calls.at(-1)![0] as { ok: boolean; total: number; fetched: number; failed: number; bytes: number };
    expect(result).toMatchObject({ ok: true, total: 3, fetched: 2, failed: 0 });
    expect(result.bytes).toBeGreaterThan(200);
  });

  it('is idempotent: a second request fetches nothing', async () => {
    const sw = load(SAVE);
    await sw.message({ type: SAVE_FILES_MESSAGE }, { postMessage: () => undefined });
    sw.fetched.length = 0;
    const reply = vi.fn();
    await sw.message({ type: SAVE_FILES_MESSAGE }, { postMessage: reply });
    expect(sw.fetched).toEqual([]);
    expect(reply.mock.calls.at(-1)![0]).toMatchObject({ ok: true, fetched: 0 });
  });

  it('a file that cannot be fetched is reported, not hidden: the page then saves "no app files"', async () => {
    const sw = load(SAVE, [], ['./assets/lazy-c.js']);
    const reply = vi.fn();
    await sw.message({ type: SAVE_FILES_MESSAGE }, { postMessage: reply });
    expect(reply.mock.calls.at(-1)![0]).toMatchObject({ ok: false, failed: 1, fetched: 2 });
  });

  it('caches ITS list: a URL, trip data or a token in the message is never used', async () => {
    const sw = load(SAVE);
    await sw.message({ type: SAVE_FILES_MESSAGE, urls: ['https://evil.test/x.js'], token: 'secret', trip: { id: 1 } }, { postMessage: () => undefined });
    expect(sw.fetched.every((u) => u.startsWith(SCOPE))).toBe(true);
    expect(sw.fetched).toHaveLength(3);
  });

  it('still answers the pre-rename message name (a page cached before the rename)', async () => {
    const sw = load(SAVE);
    const reply = vi.fn();
    await sw.message({ type: 'japan-trip:save-trip-files' }, { postMessage: reply });
    expect(reply.mock.calls.at(-1)![0]).toMatchObject({ ok: true });
  });

  it('ignores every other message', async () => {
    const sw = load(SAVE);
    const reply = vi.fn();
    await sw.message({ type: 'something-else' }, { postMessage: reply });
    await sw.message('japan-trip:save-trip-files', { postMessage: reply });
    await sw.message(null, { postMessage: reply });
    expect(sw.fetched).toEqual([]);
    expect(reply).not.toHaveBeenCalled();
  });

  it('a page that went away (closed port) does not break the worker', async () => {
    const sw = load(SAVE);
    await expect(sw.message({ type: SAVE_FILES_MESSAGE }, { postMessage: () => { throw new Error('closed'); } })).resolves.toBeUndefined();
  });

  it('the message type is the same string on both sides', () => {
    expect(RAW).toContain(`'${SAVE_FILES_MESSAGE}'`);
  });
});

describe('the page side', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('no service worker support: null, no throw', async () => {
    vi.stubGlobal('navigator', {});
    expect(await askWorkerForTripFiles(50)).toBeNull();
  });

  it('no registration (dev server, first visit): null', async () => {
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => undefined, ready: new Promise(() => undefined) } });
    expect(await askWorkerForTripFiles(50)).toBeNull();
  });

  it('sends the command with a port and resolves with the worker\'s answer', async () => {
    const posted: Array<{ data: unknown; ports: MessagePort[] }> = [];
    const worker = {
      postMessage: (data: unknown, ports: MessagePort[]) => {
        posted.push({ data, ports });
        queueMicrotask(() => ports[0]!.postMessage({ ok: true, total: 2, fetched: 2, failed: 0, bytes: 99 }));
      },
    };
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => ({ active: worker }), ready: Promise.resolve({ active: worker }) } });
    const result = await askWorkerForTripFiles(2000);
    expect(result).toEqual({ ok: true, total: 2, fetched: 2, failed: 0, bytes: 99 });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.data).toEqual({ type: SAVE_FILES_MESSAGE }); // a command, nothing else
  });

  it('a worker that does not answer in time, or answers nonsense, reads as no answer', async () => {
    const silent = { postMessage: () => undefined };
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => ({ active: silent }), ready: Promise.resolve({ active: silent }) } });
    expect(await askWorkerForTripFiles(30)).toBeNull();
    const odd = { postMessage: (_d: unknown, ports: MessagePort[]) => queueMicrotask(() => ports[0]!.postMessage({ hello: 1 })) };
    vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => ({ active: odd }), ready: Promise.resolve({ active: odd }) } });
    expect(await askWorkerForTripFiles(500)).toBeNull();
  });
});

describe('the list stamped into the worker at build time', () => {
  function fakeBuild(files: Record<string, string>): string {
    const out = mkdtempSync(join(tmpdir(), 'sw-save-'));
    mkdirSync(join(out, 'assets'), { recursive: true });
    writeFileSync(join(out, 'sw.js'), RAW);
    for (const [name, body] of Object.entries(files)) writeFileSync(join(out, name), body);
    return out;
  }

  const BUILD = {
    'trip.html': '<script type="module" src="/assets/trip-E.js"></script><link rel="modulepreload" href="/assets/shared-S.js"><link rel="stylesheet" href="/assets/trip-view-V.css">',
    'trip-edit.html': '<script type="module" src="/assets/edit-X.js"></script>',
    'index.html': '<script type="module" src="/assets/main-M.js"></script><link rel="modulepreload" href="/assets/shared-S.js">',
    'assets/trip-E.js': 'import "./shared-S.js";const l=()=>import("./lazy-L.js");const d=["assets/lazy-L.js","assets/lazy-L.css"];',
    'assets/shared-S.js': 'export const s=1',
    'assets/lazy-L.js': 'import "./deep-D.js"',
    'assets/lazy-L.css': 'a{}',
    'assets/deep-D.js': 'export const d=1',
    'assets/trip-view-V.css': 'b{}',
    'assets/edit-X.js': 'export const e=1',
    'assets/main-M.js': 'import "./shared-S.js"',
  };

  it('is the trip page\'s whole closure (entry, stylesheet, static and lazy imports, their imports) minus the install\'s precache', () => {
    const out = fakeBuild(BUILD);
    const all = saveAssets(out, []);
    expect(all).toEqual(['./assets/deep-D.js', './assets/lazy-L.css', './assets/lazy-L.js', './assets/shared-S.js', './assets/trip-E.js', './assets/trip-view-V.css']);
    expect(all).not.toContain('./assets/edit-X.js'); // the editor is not part of the save (WP-11 adds it)
    expect(saveAssets(out, ['./assets/shared-S.js', './assets/trip-E.js'])).toEqual(['./assets/deep-D.js', './assets/lazy-L.css', './assets/lazy-L.js', './assets/trip-view-V.css']);
  });

  it('the plugin stamps it into sw.js as SAVE_ASSETS, apart from the precache list', () => {
    const out = fakeBuild(BUILD);
    const plugin = swVersionPlugin() as unknown as { configResolved: (c: { root: string; build: { outDir: string } }) => void; closeBundle: () => void };
    plugin.configResolved({ root: out, build: { outDir: '.' } });
    plugin.closeBundle();
    const sw = readFileSync(join(out, 'sw.js'), 'utf8');
    expect(sw).not.toContain('__SAVE_ASSETS__');
    const save = /const SAVE_ASSETS = (\[.*?\])/s.exec(sw)![1]!;
    const build = /const BUILD_ASSETS = (\[.*?\])/s.exec(sw)![1]!;
    expect(JSON.parse(save)).toContain('./assets/trip-E.js');
    expect(JSON.parse(build)).not.toContain('./assets/trip-E.js'); // not at install
  });
});
