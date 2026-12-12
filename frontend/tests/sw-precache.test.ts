import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import vm from 'vm';
import { swVersionPlugin } from '../build/swVersionPlugin';

const SW_SRC = readFileSync(resolve(__dirname, '../public/sw.js'), 'utf8');

function fakeBuild(files: Record<string, string>): string {
  const out = mkdtempSync(join(tmpdir(), 'sw-precache-'));
  mkdirSync(join(out, 'assets'), { recursive: true });
  writeFileSync(join(out, 'sw.js'), SW_SRC);
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(out, name, '..'), { recursive: true });
    writeFileSync(join(out, name), body);
  }
  return out;
}

function stamp(out: string): string {
  const plugin = swVersionPlugin() as unknown as {
    configResolved: (c: { root: string; build: { outDir: string } }) => void;
    closeBundle: () => void;
  };
  plugin.configResolved({ root: out, build: { outDir: '.' } });
  plugin.closeBundle();
  return readFileSync(join(out, 'sw.js'), 'utf8');
}

async function installedUrls(sw: string): Promise<string[]> {
  const added: string[] = [];
  const listeners: Record<string, (e: unknown) => void> = {};
  vm.runInNewContext(sw, {
    self: { addEventListener: (t: string, f: (e: unknown) => void) => void (listeners[t] = f), skipWaiting() {}, clients: { claim() {} } },
    caches: {
      open: async () => ({
        addAll: async (urls: string[]) => void added.push(...urls),
        add: async (url: string) => void added.push(url),
      }),
    },
    fetch: async () => undefined,
    console,
  });
  let installed: Promise<unknown> = Promise.resolve();
  listeners['install']!({ waitUntil: (p: Promise<unknown>) => (installed = p) });
  await installed;
  return added;
}

describe('service worker precache stamping', () => {
  it('precaches the startup assets of the public pages (and their lazy map chunks), not every emitted chunk', async () => {
    const out = fakeBuild({
      'assets/main-abc.js': 'import("./x");__vite__mapDeps=["assets/leaflet-def.js","assets/map-9.js"]',
      'assets/map-9.js': 'm', 'assets/Navbar-ghi.css': 'c', 'assets/Navbar-xyz.js': 'n',
      'assets/leaflet-def.js': 'b', 'assets/aiPlanner-1.js': 'lazy', 'assets/trip-edit-2.js': 'lazy',
      'assets/inter-latin-400-a1.woff2': 'f', 'assets/inter-latin-600-a2.woff2': 'f',
      'assets/inter-latin-500-a3.woff2': 'f', 'assets/inter-latin-ext-400-a4.woff2': 'f', 'assets/img/x-1.png': 'd',
      'index.html': [
        '<script type="module" crossorigin src="/PruebaMapJapan/assets/main-abc.js"></script>',
        '<link rel="modulepreload" crossorigin href="/PruebaMapJapan/assets/Navbar-xyz.js">',
        '<link rel="stylesheet" crossorigin href="/PruebaMapJapan/assets/Navbar-ghi.css">',
        '<link rel="icon" href="/PruebaMapJapan/assets/img/x-1.png">',
      ].join('\n'),
      'trip-edit.html': '<script type="module" src="/PruebaMapJapan/assets/trip-edit-2.js"></script>',
    });
    const sw = stamp(out);
    expect(sw).not.toContain('__BUILD_ASSETS__');
    expect(sw).not.toContain('__BUILD_VERSION__');
    const urls = await installedUrls(sw);
    expect(urls).toEqual(expect.arrayContaining([
      './index.html', './tokyo.html', './dashboard.html', './trip.html', './trip-edit.html', './profile.html', './manifest.json',
      './assets/main-abc.js', './assets/Navbar-xyz.js', './assets/Navbar-ghi.css',
      './assets/leaflet-def.js', './assets/map-9.js', // lazy map chunks named by the entry script
      './assets/inter-latin-400-a1.woff2',
    ]));
    for (const lazy of ['aiPlanner-1.js', 'trip-edit-2.js', 'inter-latin-600-a2.woff2', 'inter-latin-500-a3.woff2', 'inter-latin-ext-400-a4.woff2', 'img/x-1.png']) {
      expect(urls).not.toContain(`./assets/${lazy}`);
    }
    expect(urls.every((u) => u.startsWith('./'))).toBe(true);
  });

  it('cache version changes when an asset changes and the asset list is deterministic', () => {
    const a = stamp(fakeBuild({ 'assets/main-1.js': 'v1' }));
    const b = stamp(fakeBuild({ 'assets/main-1.js': 'v2' }));
    const a2 = stamp(fakeBuild({ 'assets/main-1.js': 'v1' }));
    const name = (s: string): string => /tplan-([0-9a-f]{12})/.exec(s)![1]!;
    expect(name(a)).not.toBe(name(b));
    expect(name(a)).toBe(name(a2));
  });

  it('the unstamped source still parses (dev/test) and precaches only the shell', async () => {
    const urls = await installedUrls(SW_SRC.replace(/__BUILD_VERSION__/g, 'dev'));
    expect(urls).toContain('./index.html');
    expect(urls.some((u) => u.includes('assets/'))).toBe(false);
  });
});
