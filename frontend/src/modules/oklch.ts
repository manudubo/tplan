/**
 * Colour maths for the trip theme taken from its cover (docs/design/COVER-THEME.md): OKLab / OKLCH (Bjorn Ottosson, 2020)
 * to and from sRGB, gamut mapping by chroma, and the WCAG 2.x contrast ratio.
 *
 * Pure and dependency-free. The contrast formula is the one the repo's token tests use (sRGB threshold 0.03928, as WCAG 2
 * writes it), so a pair this module accepts is a pair `ui-fill-pairs` and `ui-contrast-tokens` would accept.
 */

/** A colour in OKLCH: `l` 0..1, `c` 0..~0.4, `h` in degrees 0..360. */
export interface Oklch { l: number; c: number; h: number }
/** sRGB channels 0..1 (gamma encoded). */
export type Rgb = [number, number, number];

const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number): number => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

export function srgbToOklch([r, g, b]: Rgb): Oklch {
  const lr = toLinear(r), lg = toLinear(g), lb = toLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const c = Math.hypot(A, B);
  let h = (Math.atan2(B, A) * 180) / Math.PI;
  if (h < 0) h += 360;
  return { l: L, c, h: c < 1e-6 ? 0 : h };
}

/** The sRGB of an OKLCH colour, NOT clamped: a channel outside 0..1 means the colour is outside the sRGB gamut. */
export function oklchToSrgbUnclamped({ l: L, c, h }: Oklch): Rgb {
  const rad = (h * Math.PI) / 180;
  const A = c * Math.cos(rad), B = c * Math.sin(rad);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  const lr = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  const enc = (x: number): number => (x < 0 ? -toGamma(-x) : toGamma(x));
  return [enc(lr), enc(lg), enc(lb)];
}

const EPS = 1e-4;
export function inGamut(color: Oklch): boolean {
  return oklchToSrgbUnclamped(color).every((v) => v >= -EPS && v <= 1 + EPS);
}

/**
 * The colour with the same lightness and hue and the largest chroma, up to its own, that sRGB can show (CSS Color 4 maps
 * gamut by lowering chroma too, so the hue the seed gave is kept). Binary search, 20 steps: under 1e-6 of chroma.
 */
export function gamutMap(color: Oklch): Oklch {
  if (inGamut(color)) return color;
  let lo = 0, hi = color.c;
  for (let i = 0; i < 20; i++) {
    const mid = (lo + hi) / 2;
    if (inGamut({ ...color, c: mid })) lo = mid; else hi = mid;
  }
  return { ...color, c: lo };
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

export function rgbToHex([r, g, b]: Rgb): string {
  return `#${[r, g, b].map((v) => Math.round(clamp01(v) * 255).toString(16).padStart(2, '0')).join('')}`;
}

export function hexToRgb(hex: string): Rgb {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`not a #rrggbb colour: ${hex}`);
  const n = parseInt(m[1]!, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** OKLCH to an 8-bit hex, gamut mapped first. */
export function oklchToHex(color: Oklch): string {
  return rgbToHex(oklchToSrgbUnclamped(gamutMap(color)));
}

/** The CSS `oklch()` of a colour, rounded so it stays short (L to 0.01 %, C to 1e-4, h to 0.01 degree). */
export function oklchCss({ l, c, h }: Oklch): string {
  const r = (v: number, d: number): number => Math.round(v * 10 ** d) / 10 ** d;
  return `oklch(${r(l * 100, 2)}% ${r(c, 4)} ${r(h, 2)})`;
}

/** Parse what `oklchCss` writes (`oklch(L% C h)`). */
export function parseOklchCss(css: string): Oklch {
  const m = /^oklch\(\s*([\d.]+)%\s+([\d.]+)\s+([\d.]+)\s*\)$/.exec(css.trim());
  if (!m) throw new Error(`not an oklch() colour: ${css}`);
  return { l: Number(m[1]) / 100, c: Number(m[2]), h: Number(m[3]) };
}

/** WCAG 2.x relative luminance of an sRGB colour (the 0.03928 threshold the spec text uses). */
export function luminance([r, g, b]: Rgb): number {
  const f = (s: number): number => (s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** WCAG 2.x contrast ratio, 1..21. */
export function contrast(a: Rgb, b: Rgb): number {
  const la = luminance(a), lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** `fg` at `alpha` over the opaque `bg` (a tint on a surface). */
export function over(fg: Rgb, alpha: number, bg: Rgb): Rgb {
  return [0, 1, 2].map((i) => fg[i]! * alpha + bg[i]! * (1 - alpha)) as Rgb;
}
