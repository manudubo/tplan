/**
 * The trip's colour taken from its cover photo (docs/design/COVER-THEME.md; audit 2026-12-12, annex 03, I-5 and I-6).
 *
 *   1. `seedFromPixels`: one seed colour from the pixels of the cover drawn small (a hue histogram weighted by chroma, the
 *      winning window of hues averaged). Deterministic: the same pixels always give the same seed.
 *   2. `deriveCoverTheme`: from the seed, an accent for text and borders and a fill with its ink, for the light theme and for
 *      the dark theme. The hue (and the chroma, capped) come from the photo; the lightness is fixed per theme and only moves,
 *      step by step, until every pair passes WCAG 2.x AA on every surface of that theme (4.5:1 for text, 3:1 for a fill
 *      against its surface). A grey, very dark or very light cover, or a seed no lightness can save, gives null: the page keeps
 *      the default tokens.
 *   3. `coverThemeProperties`: the scoped custom properties an element gets (cover-theme.css maps them onto the --jp-accent*
 *      tokens inside that element only). Error, success and warning colours are never part of it.
 *
 * Pure and dependency-free; the DOM side (drawing the picture, the cache, the fade) is coverThemeApply.ts.
 */

import {
  contrast, gamutMap, hexToRgb, oklchCss, oklchToHex, over, srgbToOklch, type Oklch, type Rgb,
} from '@/modules/oklch';

// ---------------------------------------------------------------------------
// 1. Seed
// ---------------------------------------------------------------------------

/** Side of the square the cover is drawn to before counting (48 x 48 = 2304 pixels: enough for a dominant hue, under 2 ms). */
export const SAMPLE_SIZE = 48;
const BINS = 36; // 10 degrees each
/** Pixels darker or lighter than this carry no reliable hue (shadows, sky blown out, paper). */
const PIXEL_L_MIN = 0.2;
const PIXEL_L_MAX = 0.92;
/** Below this chroma a pixel is grey: it adds nothing to the histogram. */
const PIXEL_C_MIN = 0.02;
/** A seed this grey would give an unstable hue (annex 03, I-6): the default tokens instead. */
export const SEED_C_MIN = 0.04;
/** Seeds outside this lightness are a near-black or near-white cover: the default tokens instead. */
export const SEED_L_MIN = 0.2;
export const SEED_L_MAX = 0.92;
/** At least this share of the pixels must be mid-tones, and this share must be coloured in the winning hues. */
const MIN_MIDTONE_SHARE = 0.2;
const MIN_HUE_SHARE = 0.03;

/**
 * The seed of an RGBA pixel buffer (what `getImageData` gives), or null for a cover that should keep the default colours.
 * Each mid-tone pixel votes for its 10-degree hue bin with its chroma; the best window of three neighbouring bins wins
 * (ties: the lowest hue, so the answer never depends on order); the seed is the chroma-weighted mean inside that window.
 */
export function seedFromPixels(data: ArrayLike<number>): Oklch | null {
  const weight = new Float64Array(BINS);
  const px: Array<{ l: number; c: number; h: number; bin: number }> = [];
  let opaque = 0;
  let midtones = 0;
  for (let i = 0; i + 3 < data.length; i += 4) {
    if (data[i + 3]! < 128) continue;
    opaque++;
    const o = srgbToOklch([data[i]! / 255, data[i + 1]! / 255, data[i + 2]! / 255]);
    if (o.l < PIXEL_L_MIN || o.l > PIXEL_L_MAX) continue;
    midtones++;
    if (o.c < PIXEL_C_MIN) continue;
    const bin = Math.floor(o.h / (360 / BINS)) % BINS;
    weight[bin] += o.c;
    px.push({ ...o, bin });
  }
  if (opaque === 0 || midtones / opaque < MIN_MIDTONE_SHARE || px.length === 0) return null;

  let best = 0;
  let bestScore = -1;
  for (let b = 0; b < BINS; b++) {
    const score = weight[(b + BINS - 1) % BINS]! + weight[b]! + weight[(b + 1) % BINS]!;
    if (score > bestScore + 1e-12) { best = b; bestScore = score; }
  }
  const inWindow = (bin: number): boolean => Math.min((bin - best + BINS) % BINS, (best - bin + BINS) % BINS) <= 1;

  let sw = 0, sx = 0, sy = 0, sc = 0, sl = 0, coloured = 0;
  for (const p of px) {
    if (!inWindow(p.bin)) continue;
    const rad = (p.h * Math.PI) / 180;
    sw += p.c;
    sx += p.c * Math.cos(rad);
    sy += p.c * Math.sin(rad);
    sc += p.c * p.c;
    sl += p.c * p.l;
    if (p.c >= SEED_C_MIN) coloured++;
  }
  if (sw === 0 || coloured / opaque < MIN_HUE_SHARE) return null;
  let h = (Math.atan2(sy, sx) * 180) / Math.PI;
  if (h < 0) h += 360;
  const seed = { l: sl / sw, c: sc / sw, h };
  return seed.c < SEED_C_MIN ? null : seed;
}

// ---------------------------------------------------------------------------
// 2. Derivation
// ---------------------------------------------------------------------------

/** One colour as both CSS forms: `hex` (sRGB, the fallback) and `css` (oklch() of the same 8-bit colour, so both paint alike). */
export interface Swatch { hex: string; css: string }

export interface CoverThemeSide {
  /** Text, links, borders, icons and the focus ring on the theme's surfaces (>= 4.5:1). */
  accent: Swatch;
  accentHover: Swatch;
  /** A fill under text (>= 3:1 against the surfaces) and its ink (>= 4.5:1 on the fill and on its hover). */
  solid: Swatch;
  solidHover: Swatch;
  on: Swatch;
  /** Tints of the accent, as rgba(): decoration behind accent text (the accent stays >= 4.5:1 on them). */
  subtle: string;
  border: string;
}

export interface CoverTheme { seed: Oklch; light: CoverThemeSide; dark: CoverThemeSide }

/**
 * The surfaces of each theme in core.css (--jp-bg, --jp-surface, --jp-surface-raised); tests/cover-theme.test.ts keeps them
 * equal to the tokens. Every derived pair is checked against each of them.
 */
export const LIGHT_SURFACES = ['#f6f3ee', '#fffdf9'] as const;
export const DARK_SURFACES = ['#121214', '#1a1a1e', '#232328'] as const;

/** WCAG 2.x AA: 4.5:1 for text (1.4.3), 3:1 for a fill or an icon (1.4.11). The search asks a little more, for rounding. */
export const TEXT_MIN = 4.5;
export const NON_TEXT_MIN = 3;
const MARGIN = 0.05;

interface SideSpec {
  surfaces: readonly string[];
  /** Where the lightness search starts (a fixed tone per theme, like Material's tone 40 / 80) and which way it moves. */
  start: number;
  step: number;
  limit: number;
  chromaCap: number;
  /** Hover: this much lighter (+) or darker (-), the direction that only adds contrast with the ink. */
  hover: number;
  /** Alpha of the subtle tint and of the border. */
  subtleAlpha: number;
  borderAlpha: number;
  /** Ink on the fill: white in light; a near-black of the same hue in dark (the fill there is light, like --jp-success-fill). */
  ink: (h: number) => Oklch;
}

const WHITE: Oklch = { l: 1, c: 0, h: 0 };

const LIGHT: SideSpec = {
  surfaces: LIGHT_SURFACES, start: 0.52, step: -0.005, limit: 0.2, chromaCap: 0.16, hover: -0.06,
  subtleAlpha: 0.08, borderAlpha: 0.2, ink: () => WHITE,
};
const DARK: SideSpec = {
  surfaces: DARK_SURFACES, start: 0.8, step: 0.005, limit: 0.96, chromaCap: 0.12, hover: 0.05,
  subtleAlpha: 0.15, borderAlpha: 0.2, ink: (h) => ({ l: 0.2, c: 0.02, h }),
};

function swatch(color: Oklch): { swatch: Swatch; rgb: Rgb } {
  const hex = oklchToHex(color);
  const rgb = hexToRgb(hex);
  return { swatch: { hex, css: oklchCss(srgbToOklch(rgb)) }, rgb };
}

const rgba = ([r, g, b]: Rgb, a: number): string => `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;

/** Every pair of one side, measured on the rounded 8-bit colours that will be painted. */
function sidePasses(spec: SideSpec, accent: Rgb, hover: Rgb, ink: Rgb): boolean {
  const text = TEXT_MIN + MARGIN;
  const nonText = NON_TEXT_MIN + MARGIN;
  for (const hexSurface of spec.surfaces) {
    const surface = hexToRgb(hexSurface);
    const tint = over(accent, spec.subtleAlpha, surface);
    if (contrast(accent, surface) < text || contrast(hover, surface) < text || contrast(accent, tint) < text) return false;
    // The fill is the accent and its hover is the accent hover: as a shape on the surface each needs 3:1.
    if (contrast(accent, surface) < nonText || contrast(hover, surface) < nonText) return false;
  }
  return contrast(ink, accent) >= text && contrast(ink, hover) >= text;
}

function deriveSide(seed: Oklch, spec: SideSpec): CoverThemeSide | null {
  const c = Math.min(seed.c, spec.chromaCap);
  const ink = swatch(gamutMap(spec.ink(seed.h)));
  for (let l = spec.start; spec.step < 0 ? l >= spec.limit : l <= spec.limit; l += spec.step) {
    const base = swatch(gamutMap({ l, c, h: seed.h }));
    const hover = swatch(gamutMap({ l: l + spec.hover, c, h: seed.h }));
    if (!sidePasses(spec, base.rgb, hover.rgb, ink.rgb)) continue;
    return {
      accent: base.swatch,
      accentHover: hover.swatch,
      solid: base.swatch,
      solidHover: hover.swatch,
      on: ink.swatch,
      subtle: rgba(base.rgb, spec.subtleAlpha),
      border: rgba(base.rgb, spec.borderAlpha),
    };
  }
  return null;
}

/** The theme of a seed, or null when the default tokens should stay (no seed, a grey or extreme seed, nothing passes). */
export function deriveCoverTheme(seed: Oklch | null): CoverTheme | null {
  if (!seed || !(seed.c >= SEED_C_MIN) || seed.l < SEED_L_MIN || seed.l > SEED_L_MAX) return null;
  const light = deriveSide(seed, LIGHT);
  const dark = deriveSide(seed, DARK);
  return light && dark ? { seed, light, dark } : null;
}

// ---------------------------------------------------------------------------
// 3. Custom properties
// ---------------------------------------------------------------------------

/** Names of the scoped properties (cover-theme.css reads exactly these). */
export const COVER_THEME_PROPS = [
  'accent', 'accent-hover', 'solid', 'solid-hover', 'on', 'subtle', 'border',
] as const;

/**
 * The properties to set on the themed element: `--cover-<side>-<name>` for both sides, so the person's light or dark choice
 * (and a switch while the page is open) picks its own set in CSS. `oklch` true writes oklch(), false the sRGB hex fallback
 * (a browser at the floor without oklch(): Chrome 100 to 110, docs/design/BROWSER-SUPPORT.md).
 */
export function coverThemeProperties(theme: CoverTheme, oklch: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [side, s] of [['l', theme.light], ['d', theme.dark]] as const) {
    const pick = (w: Swatch): string => (oklch ? w.css : w.hex);
    out[`--cover-${side}-accent`] = pick(s.accent);
    out[`--cover-${side}-accent-hover`] = pick(s.accentHover);
    out[`--cover-${side}-solid`] = pick(s.solid);
    out[`--cover-${side}-solid-hover`] = pick(s.solidHover);
    out[`--cover-${side}-on`] = pick(s.on);
    out[`--cover-${side}-subtle`] = s.subtle;
    out[`--cover-${side}-border`] = s.border;
  }
  return out;
}
