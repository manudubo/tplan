import { afterEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { isCoverThemeEnabled, themeFromCover } from '@/modules/coverThemeFlag';
import { applyCoverTheme, keptSeed, MAX_SEEDS, keepSeed, type ApplyDeps } from '@/modules/coverThemeApply';
import { COVER_THEME_STORE, clearCoverCache } from '@/modules/coverCache';
import { SAMPLE_SIZE } from '@/modules/coverTheme';
import type { CoverSource } from '@/modules/tripCover';

/**
 * The DOM side of the trip colour from its cover (docs/design/COVER-THEME.md): the switch is off by default and then
 * nothing changes; on, the scoped properties land on the one element, once the colour is known, kept per trip and cover
 * version, and cleared for a link, no cover or a grey picture.
 */

const photo = (version = '0123456789abcdef', tripId = 't1'): CoverSource => ({ kind: 'photo', tripId, version });

function pixels(rgb: [number, number, number]): Uint8ClampedArray {
  const data = new Uint8ClampedArray(SAMPLE_SIZE * SAMPLE_SIZE * 4);
  for (let i = 0; i < data.length; i += 4) data.set([...rgb, 255], i);
  return data;
}

function fakeDeps(rgb: [number, number, number] = [20, 90, 200], over: Partial<ApplyDeps> = {}): ApplyDeps & { reads: number } {
  const deps = {
    reads: 0,
    photoUrl: async () => 'blob:cover',
    readPixels: async () => { deps.reads++; return pixels(rgb); },
    storage: () => localStorage,
    supportsOklch: () => true,
    ...over,
  };
  return deps;
}

afterEach(() => { localStorage.clear(); vi.useRealTimers(); });

describe('VITE_FEATURE_COVER_THEME', () => {
  it('is off unless set to true, 1, on or yes', () => {
    expect(isCoverThemeEnabled(undefined)).toBe(false);
    expect(isCoverThemeEnabled('')).toBe(false);
    expect(isCoverThemeEnabled('false')).toBe(false);
    for (const v of ['true', '1', 'on', 'YES']) expect(isCoverThemeEnabled(v)).toBe(true);
    expect(isCoverThemeEnabled()).toBe(false); // the test build sets nothing: off
  });

  it('off: loads nothing and leaves the element exactly as it was', async () => {
    const el = document.createElement('article');
    el.className = 'trip-card';
    const before = el.outerHTML;
    const load = vi.fn();
    themeFromCover(el, photo(), { load });
    themeFromCover(el, photo(), { flag: 'false', load });
    await new Promise((r) => setTimeout(r, 0));
    expect(load).not.toHaveBeenCalled();
    expect(el.outerHTML).toBe(before);
    expect(el.getAttribute('style')).toBeNull();
  });

  it('on: loads the chunk and hands it the element and the cover', async () => {
    const el = document.createElement('header');
    const applyCover = vi.fn(async () => {});
    themeFromCover(el, photo(), { flag: 'true', load: async () => ({ applyCoverTheme: applyCover }) as never });
    await new Promise((r) => setTimeout(r, 0));
    expect(applyCover).toHaveBeenCalledWith(el, photo(), undefined);
  });

  it('is wired like the other switches: optionalEnv, Dockerfile, compose (default false), .env.example, the self-hosting doc', () => {
    const read = (p: string): string => readFileSync(resolve(__dirname, '../..', p), 'utf8');
    expect(read('frontend/build/optionalEnv.ts')).toContain("'VITE_FEATURE_COVER_THEME'");
    expect(read('deploy/selfhost/frontend/Dockerfile')).toMatch(/ARG VITE_FEATURE_COVER_THEME=/);
    expect(read('deploy/selfhost/frontend/Dockerfile')).toContain('VITE_FEATURE_COVER_THEME=${VITE_FEATURE_COVER_THEME}');
    expect(read('deploy/selfhost/docker-compose.frontend.yml')).toContain('VITE_FEATURE_COVER_THEME: ${FEATURE_COVER_THEME:-false}');
    expect(read('deploy/selfhost/.env.example')).toMatch(/^FEATURE_COVER_THEME=false$/m);
    expect(read('docs/SELF-HOSTING.md')).toContain('FEATURE_COVER_THEME');
    expect(read('docs/design/COVER-THEME.md')).toMatch(/## Garantías de contraste[\s\S]*## Qué medir[\s\S]*## Riesgos[\s\S]*## Pendiente/);
    expect(read('docs/design/DESIGN-TOKENS.md')).toContain('docs/design/COVER-THEME.md');
  });

  it('is called for the trip card, the trip header and the editor bar only (never the app chrome or the sign-in)', () => {
    const src = (p: string): string => readFileSync(resolve(__dirname, '../src', p), 'utf8');
    expect(src('pages/tripCards.ts')).toMatch(/themeFromCover\(card, coverSourceOf\(trip\)\)/);
    expect(src('pages/tripDetail.ts')).toMatch(/themeFromCover\(byId\('trip-header'\)/);
    expect(src('pages/trip-edit/app.ts')).toMatch(/themeFromCover\(heading\.closest<HTMLElement>\('\.te-bar'\)/);
    // Every caller in src/: the three trip views and the module itself, nothing in the nav, the shell or the sign-in.
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(join(dir, e.name)) : /\.ts$/.test(e.name) ? [join(dir, e.name)] : []);
    const root = resolve(__dirname, '../src');
    const callers = walk(root).filter((f) => /themeFromCover\(|applyCoverTheme\(/.test(readFileSync(f, 'utf8'))).map((f) => relative(root, f)).sort();
    expect(callers).toEqual(['modules/coverThemeApply.ts', 'modules/coverThemeFlag.ts', 'pages/trip-edit/app.ts', 'pages/tripCards.ts', 'pages/tripDetail.ts']);
  });
});

describe('applyCoverTheme', () => {
  it('sets both themes\' properties and the scope attribute once the colour is known, and keeps the seed', async () => {
    const el = document.createElement('article');
    const deps = fakeDeps();
    await applyCoverTheme(el, photo(), undefined, deps);
    expect(el.hasAttribute('data-cover-theme')).toBe(true);
    expect(el.style.getPropertyValue('--cover-l-solid')).toMatch(/^oklch\(/);
    expect(el.style.getPropertyValue('--cover-d-on')).toMatch(/^oklch\(/);
    expect(keptSeed('t1:0123456789abcdef', localStorage)).toMatchObject({ h: expect.any(Number) });
    expect(el.hasAttribute('data-cover-theme-fade')).toBe(true); // first read: the colour fades in
  });

  it('writes the sRGB fallback where oklch() is not supported', async () => {
    const el = document.createElement('article');
    await applyCoverTheme(el, photo(), undefined, fakeDeps(undefined, { supportsOklch: () => false }));
    expect(el.style.getPropertyValue('--cover-l-solid')).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('a kept seed applies at once, without reading the picture again and without a fade', async () => {
    const deps = fakeDeps();
    await applyCoverTheme(document.createElement('div'), photo(), undefined, deps);
    const card = document.createElement('article');
    await applyCoverTheme(card, photo(), undefined, deps);
    expect(deps.reads).toBe(1);
    expect(card.hasAttribute('data-cover-theme')).toBe(true);
    expect(card.hasAttribute('data-cover-theme-fade')).toBe(false);
  });

  it('a new cover version is read again (the cache is per trip and version)', async () => {
    const deps = fakeDeps();
    const el = document.createElement('article');
    await applyCoverTheme(el, photo('0123456789abcdef'), undefined, deps);
    await applyCoverTheme(el, photo('fedcba9876543210'), undefined, deps);
    expect(deps.reads).toBe(2);
  });

  it('a grey cover keeps the default tokens (and remembers that)', async () => {
    const el = document.createElement('article');
    const deps = fakeDeps([128, 128, 128]);
    await applyCoverTheme(el, photo(), undefined, deps);
    expect(el.hasAttribute('data-cover-theme')).toBe(false);
    expect(el.getAttribute('style') ?? '').not.toContain('--cover-');
    expect(keptSeed('t1:0123456789abcdef', localStorage)).toBeNull();
  });

  it('a link or no cover clears what was there', async () => {
    const el = document.createElement('article');
    await applyCoverTheme(el, photo(), undefined, fakeDeps());
    await applyCoverTheme(el, { kind: 'link', url: 'https://example.org/a.jpg' }, undefined, fakeDeps());
    expect(el.hasAttribute('data-cover-theme')).toBe(false);
    expect(el.getAttribute('style') ?? '').not.toContain('--cover-');
  });

  it('a picture that cannot be read keeps the defaults and is tried again next time', async () => {
    const el = document.createElement('article');
    await applyCoverTheme(el, photo(), undefined, fakeDeps(undefined, { readPixels: async () => { throw new Error('decode'); } }));
    expect(el.hasAttribute('data-cover-theme')).toBe(false);
    expect(keptSeed('t1:0123456789abcdef', localStorage)).toBeUndefined();
  });

  it('the newest cover wins when an older read finishes later', async () => {
    const el = document.createElement('article');
    let release!: () => void;
    const slow = fakeDeps([200, 30, 40], { readPixels: () => new Promise((r) => { release = () => r(pixels([200, 30, 40])); }) });
    const first = applyCoverTheme(el, photo('0123456789abcdef'), undefined, slow);
    await applyCoverTheme(el, { kind: 'none' }, undefined, fakeDeps());
    await new Promise((r) => setTimeout(r, 0));
    release();
    await first;
    expect(el.hasAttribute('data-cover-theme')).toBe(false);
  });

  it('keeps at most MAX_SEEDS covers, oldest dropped first, and forgets them with the cover cache at sign-out', () => {
    for (let i = 0; i < MAX_SEEDS + 5; i++) keepSeed(`t${i}:v`, { l: 0.5, c: 0.1, h: i }, localStorage);
    const kept = JSON.parse(localStorage.getItem(COVER_THEME_STORE)!) as Record<string, unknown>;
    expect(Object.keys(kept)).toHaveLength(MAX_SEEDS);
    expect(kept['t0:v']).toBeUndefined();
    clearCoverCache();
    expect(localStorage.getItem(COVER_THEME_STORE)).toBeNull();
  });
});
