/**
 * The DOM side of the trip colour taken from its cover (docs/design/COVER-THEME.md): draw the uploaded cover small, take
 * its seed, keep the seed per trip and cover version, and set the scoped properties on one element. Loaded only when
 * VITE_FEATURE_COVER_THEME is on (coverThemeFlag.ts), with its stylesheet.
 *
 * Only an uploaded photo counts: it reaches the page as a same-origin blob: URL, so the canvas can read it. A cover given as
 * a link is another origin (the canvas would be tainted) and keeps the default colours.
 *
 * No layout shift: only custom properties and two data attributes change, after the colour is known; the first time a
 * cover is read the colours fade in (cover-theme.css, none with reduced motion); a seed already kept applies at once.
 */

import '@/styles/cover-theme.css';
import { COVER_THEME_STORE } from '@/modules/coverCache';
import { coverThemeProperties, deriveCoverTheme, SAMPLE_SIZE, seedFromPixels, COVER_THEME_PROPS } from '@/modules/coverTheme';
import { coverPhotoUrl, type CoverDeps, type CoverSource } from '@/modules/tripCover';
import type { Oklch } from '@/modules/oklch';

/** Seeds kept, oldest dropped first (as many as the cover pictures the device keeps, coverCache.ts MAX_COVERS). */
export const MAX_SEEDS = 60;
/** How long the fade attribute stays (a little over the colour transition in cover-theme.css). */
const FADE_MS = 400;

export interface ApplyDeps {
  photoUrl(source: Extract<CoverSource, { kind: 'photo' }>, coverDeps?: CoverDeps): Promise<string | null>;
  /** RGBA pixels of the picture drawn to SAMPLE_SIZE x SAMPLE_SIZE, or null when it cannot be read. */
  readPixels(url: string): Promise<ArrayLike<number> | null>;
  storage(): Storage | null;
  supportsOklch(): boolean;
}

async function readPixelsFromUrl(url: string): Promise<ArrayLike<number> | null> {
  const img = new Image();
  img.decoding = 'async';
  img.src = url;
  await img.decode();
  const canvas = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(SAMPLE_SIZE, SAMPLE_SIZE)
    : Object.assign(document.createElement('canvas'), { width: SAMPLE_SIZE, height: SAMPLE_SIZE });
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  return ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
}

const realDeps: ApplyDeps = {
  photoUrl: (source, coverDeps) => coverPhotoUrl(source, coverDeps),
  readPixels: readPixelsFromUrl,
  storage: () => { try { return localStorage; } catch { return null; } },
  supportsOklch: () => typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('color', 'oklch(50% 0.1 200)'),
};

type Kept = Record<string, Oklch | null>;

function readKept(storage: Storage | null): Kept {
  try {
    const raw = storage?.getItem(COVER_THEME_STORE);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Kept) : {};
  } catch {
    return {};
  }
}

function isSeed(v: unknown): v is Oklch {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return [o['l'], o['c'], o['h']].every((n) => typeof n === 'number' && Number.isFinite(n));
}

/** The kept seed of a cover: a seed, null (read before, keeps the default colours) or undefined (never read here). */
export function keptSeed(key: string, storage: Storage | null): Oklch | null | undefined {
  const kept = readKept(storage);
  if (!(key in kept)) return undefined;
  const v = kept[key];
  return isSeed(v) ? v : null;
}

export function keepSeed(key: string, seed: Oklch | null, storage: Storage | null): void {
  if (!storage) return;
  const kept = readKept(storage);
  delete kept[key];
  kept[key] = seed ? { l: +seed.l.toFixed(4), c: +seed.c.toFixed(4), h: +seed.h.toFixed(2) } : null;
  const keys = Object.keys(kept);
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_SEEDS))) delete kept[stale];
  try { storage.setItem(COVER_THEME_STORE, JSON.stringify(kept)); } catch { /* full or private: read again next time */ }
}

/** Remove the cover colours from `el` (back to the page's tokens). */
export function clearCoverTheme(el: HTMLElement): void {
  delete el.dataset['coverTheme'];
  delete el.dataset['coverThemeFade'];
  for (const side of ['l', 'd']) for (const name of COVER_THEME_PROPS) el.style.removeProperty(`--cover-${side}-${name}`);
}

function paint(el: HTMLElement, seed: Oklch | null, fade: boolean, deps: ApplyDeps): void {
  const theme = deriveCoverTheme(seed);
  if (!theme) { clearCoverTheme(el); return; }
  for (const [prop, value] of Object.entries(coverThemeProperties(theme, deps.supportsOklch()))) el.style.setProperty(prop, value);
  if (fade) {
    el.dataset['coverThemeFade'] = '';
    setTimeout(() => { delete el.dataset['coverThemeFade']; }, FADE_MS);
  }
  el.dataset['coverTheme'] = '';
}

/**
 * Colour `el` from the trip's cover. A link or no cover clears it. The same cover twice does nothing; a newer call on the
 * same element wins over one still reading. Never throws: any failure keeps the default colours.
 */
export async function applyCoverTheme(
  el: HTMLElement,
  source: CoverSource,
  coverDeps?: CoverDeps,
  deps: ApplyDeps = realDeps,
): Promise<void> {
  if (source.kind !== 'photo') {
    delete el.dataset['coverThemeKey'];
    clearCoverTheme(el);
    return;
  }
  const key = `${source.tripId}:${source.version}`;
  if (el.dataset['coverThemeKey'] === key) return;
  el.dataset['coverThemeKey'] = key;
  const storage = deps.storage();
  const kept = keptSeed(key, storage);
  if (kept !== undefined) { paint(el, kept, false, deps); return; }

  let seed: Oklch | null = null;
  let read = false;
  try {
    const url = await deps.photoUrl(source, coverDeps);
    const pixels = url ? await deps.readPixels(url) : null;
    if (pixels) { seed = seedFromPixels(pixels); read = true; }
  } catch {
    seed = null; // a picture that does not decode: the default colours, and try again next time
  }
  if (read) keepSeed(key, seed, storage);
  if (el.dataset['coverThemeKey'] !== key) return; // another cover by now
  paint(el, seed, true, deps);
}
