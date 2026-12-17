// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  contrast, hexToRgb, oklchCss, oklchToHex, oklchToSrgbUnclamped, over, parseOklchCss, rgbToHex, srgbToOklch,
  type Oklch, type Rgb,
} from '@/modules/oklch';
import {
  COVER_THEME_PROPS, DARK_SURFACES, LIGHT_SURFACES, NON_TEXT_MIN, SAMPLE_SIZE, TEXT_MIN, coverThemeProperties, deriveCoverTheme,
  seedFromPixels, type CoverThemeSide,
} from '@/modules/coverTheme';

/**
 * Colour maths of the trip theme taken from its cover (docs/design/COVER-THEME.md): OKLCH to sRGB and back, the WCAG AA
 * contrast of every derived pair over a wide set of seeds (grey, near-black, near-white, saturated yellow and blue among
 * them), and the fallback to the default tokens.
 */

const fromHex = (hex: string): Oklch => srgbToOklch(hexToRgb(hex));
const clamp = (rgb: Rgb): Rgb => rgb.map((v) => Math.min(1, Math.max(0, v))) as Rgb;

describe('OKLCH <-> sRGB', () => {
  it('round-trips every colour of a 9-level sRGB grid', () => {
    const steps = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1];
    for (const r of steps) for (const g of steps) for (const b of steps) {
      const back = oklchToSrgbUnclamped(srgbToOklch([r, g, b]));
      expect(back[0]).toBeCloseTo(r, 5);
      expect(back[1]).toBeCloseTo(g, 5);
      expect(back[2]).toBeCloseTo(b, 5);
    }
  });

  it('matches the reference values of CSS Color 4 (white, black, sRGB red and blue)', () => {
    expect(fromHex('#ffffff').l).toBeCloseTo(1, 4);
    expect(fromHex('#ffffff').c).toBeCloseTo(0, 4);
    expect(fromHex('#000000').l).toBeCloseTo(0, 4);
    const red = fromHex('#ff0000');
    expect(red.l).toBeCloseTo(0.628, 3);
    expect(red.c).toBeCloseTo(0.2577, 3);
    expect(red.h).toBeCloseTo(29.23, 1);
    const blue = fromHex('#0000ff');
    expect(blue.l).toBeCloseTo(0.452, 3);
    expect(blue.h).toBeCloseTo(264.05, 1);
  });

  it('hex and the written oklch() survive a round trip to the same 8-bit colour', () => {
    for (const hex of ['#234a8f', '#ffd400', '#0033ff', '#1e7a34', '#c70013', '#8fabe8']) {
      expect(oklchToHex(fromHex(hex))).toBe(hex);
      expect(rgbToHex(clamp(oklchToSrgbUnclamped(parseOklchCss(oklchCss(fromHex(hex))))))).toBe(hex);
    }
  });

  it('maps an out-of-gamut colour into sRGB by lowering chroma, keeping lightness and hue', () => {
    const wild: Oklch = { l: 0.7, c: 0.4, h: 150 };
    const hex = oklchToHex(wild);
    const mapped = fromHex(hex);
    expect(mapped.l).toBeCloseTo(0.7, 2);
    expect(Math.abs(mapped.h - 150)).toBeLessThan(2);
    expect(mapped.c).toBeLessThan(0.4);
  });

  it('computes the WCAG ratio the token tests use (white on black 21, white on #234a8f about 8.6)', () => {
    expect(contrast([1, 1, 1], [0, 0, 0])).toBeCloseTo(21, 5);
    expect(contrast(hexToRgb('#ffffff'), hexToRgb('#234a8f'))).toBeGreaterThan(8.5);
  });
});

// --------------------------------------------------------------------------------------------------------------------

/** Every pair of one side, measured on both forms the page can paint: the hex fallback and the oklch() string. */
function checkSide(side: CoverThemeSide, surfaces: readonly string[], subtleAlpha: number): void {
  const forms: Array<(w: { hex: string; css: string }) => Rgb> = [
    (w) => hexToRgb(w.hex),
    (w) => clamp(oklchToSrgbUnclamped(parseOklchCss(w.css))),
  ];
  for (const rgb of forms) {
    const accent = rgb(side.accent), hover = rgb(side.accentHover), solid = rgb(side.solid), solidHover = rgb(side.solidHover), on = rgb(side.on);
    for (const hex of surfaces) {
      const surface = hexToRgb(hex);
      expect(contrast(accent, surface)).toBeGreaterThanOrEqual(TEXT_MIN);
      expect(contrast(hover, surface)).toBeGreaterThanOrEqual(TEXT_MIN);
      expect(contrast(accent, over(accent, subtleAlpha, surface))).toBeGreaterThanOrEqual(TEXT_MIN);
      expect(contrast(solid, surface)).toBeGreaterThanOrEqual(NON_TEXT_MIN);
      expect(contrast(solidHover, surface)).toBeGreaterThanOrEqual(NON_TEXT_MIN);
    }
    expect(contrast(on, solid)).toBeGreaterThanOrEqual(TEXT_MIN);
    expect(contrast(on, solidHover)).toBeGreaterThanOrEqual(TEXT_MIN);
  }
}

const EDGE_SEEDS: Record<string, string> = {
  grey: '#808080',
  nearBlack: '#0a0a0c',
  nearWhite: '#f8f8f6',
  saturatedYellow: '#ffd400',
  saturatedBlue: '#0033ff',
  pureRed: '#ff0000',
  pureGreen: '#00ff00',
  cyan: '#00ffff',
  magenta: '#ff00ff',
  orange: '#ffa500',
  brown: '#8b5a2b',
  seaGreen: '#2e8b57',
  navy: '#1b2a6b',
  paleSky: '#cfe3f5',
};

describe('derived pairs reach WCAG AA in both themes', () => {
  it.each(Object.entries(EDGE_SEEDS))('%s (%s)', (_name, hex) => {
    const theme = deriveCoverTheme(fromHex(hex));
    if (!theme) return; // the default tokens: checked below which ones must fall back
    checkSide(theme.light, LIGHT_SURFACES, 0.08);
    checkSide(theme.dark, DARK_SURFACES, 0.15);
  });

  it('a sweep of 36 hues x 4 chromas x 5 lightnesses: every theme passes, and every usable seed gets one', () => {
    let themed = 0;
    for (let h = 0; h < 360; h += 10) for (const c of [0.05, 0.1, 0.2, 0.3]) for (const l of [0.25, 0.4, 0.55, 0.7, 0.85]) {
      const theme = deriveCoverTheme({ l, c, h });
      expect(theme, `l ${l} c ${c} h ${h}`).not.toBeNull();
      checkSide(theme!.light, LIGHT_SURFACES, 0.08);
      checkSide(theme!.dark, DARK_SURFACES, 0.15);
      themed++;
    }
    expect(themed).toBe(36 * 4 * 5);
  });

  it('saturated yellow and saturated blue keep their hue (they are themed, not dropped)', () => {
    for (const hex of [EDGE_SEEDS['saturatedYellow']!, EDGE_SEEDS['saturatedBlue']!]) {
      const seed = fromHex(hex);
      const theme = deriveCoverTheme(seed);
      expect(theme).not.toBeNull();
      const lightHue = fromHex(theme!.light.accent.hex).h;
      expect(Math.abs(lightHue - seed.h)).toBeLessThan(6);
    }
  });
});

describe('fallback to the default tokens', () => {
  it.each([['grey', '#808080'], ['near-black', '#0a0a0c'], ['near-white', '#f8f8f6'], ['beige paper', '#ece9e2']])('%s seed gives null', (_n, hex) => {
    expect(deriveCoverTheme(fromHex(hex))).toBeNull();
  });

  it('no seed, or a seed that is not a number, gives null', () => {
    expect(deriveCoverTheme(null)).toBeNull();
    expect(deriveCoverTheme({ l: 0.5, c: Number.NaN, h: 10 })).toBeNull();
  });

  const image = (fill: (i: number) => [number, number, number, number]): Uint8ClampedArray => {
    const n = SAMPLE_SIZE * SAMPLE_SIZE;
    const data = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) data.set(fill(i), i * 4);
    return data;
  };

  it('a grey, a near-black, a near-white or a transparent cover has no seed', () => {
    expect(seedFromPixels(image(() => [128, 128, 128, 255]))).toBeNull();
    expect(seedFromPixels(image(() => [8, 8, 12, 255]))).toBeNull();
    expect(seedFromPixels(image(() => [250, 250, 246, 255]))).toBeNull();
    expect(seedFromPixels(image(() => [0, 80, 255, 0]))).toBeNull();
    expect(seedFromPixels(new Uint8ClampedArray(0))).toBeNull();
  });

  it('a dark photo with a few coloured pixels (night, under 3 % in colour) has no seed', () => {
    expect(seedFromPixels(image((i) => (i % 50 === 0 ? [200, 40, 40, 255] : [10, 10, 14, 255])))).toBeNull();
  });

  it('takes the colour that dominates by chroma: half sea blue, half grey sand gives blue', () => {
    const seed = seedFromPixels(image((i) => (i % 2 ? [20, 90, 200, 255] : [150, 145, 140, 255])))!;
    expect(seed).not.toBeNull();
    expect(Math.abs(seed.h - fromHex('#145ac8').h)).toBeLessThan(1);
  });

  it('a strong small accent beats a large dull one only when it weighs more (chroma times area)', () => {
    // 70 % muted olive, 30 % saturated red: red wins on chroma x area.
    const seed = seedFromPixels(image((i) => (i % 10 < 3 ? [230, 30, 40, 255] : [120, 125, 95, 255])))!;
    expect(Math.abs(seed.h - fromHex('#e61e28').h)).toBeLessThan(1);
  });

  it('is deterministic and does not depend on pixel order', () => {
    const px = image((i) => [(i * 37) % 256, (i * 91) % 256, (i * 13) % 256, 255]);
    const a = seedFromPixels(px)!;
    expect(seedFromPixels(px)).toEqual(a);
    const reversed = new Uint8ClampedArray(px.length);
    for (let i = 0; i < px.length / 4; i++) reversed.set(px.subarray(i * 4, i * 4 + 4), px.length - (i + 1) * 4);
    const b = seedFromPixels(reversed)!;
    expect(b.h).toBeCloseTo(a.h, 6);
    expect(b.c).toBeCloseTo(a.c, 6);
    expect(b.l).toBeCloseTo(a.l, 6);
  });
});

describe('scoped properties and the stylesheet', () => {
  const theme = deriveCoverTheme(fromHex('#0033ff'))!;

  it('writes oklch() where supported and the sRGB hex fallback elsewhere, for both themes', () => {
    const modern = coverThemeProperties(theme, true);
    const floor = coverThemeProperties(theme, false);
    expect(Object.keys(modern)).toHaveLength(COVER_THEME_PROPS.length * 2);
    expect(modern['--cover-l-solid']).toMatch(/^oklch\(/);
    expect(modern['--cover-d-on']).toMatch(/^oklch\(/);
    for (const [k, v] of Object.entries(floor)) expect(v, k).not.toMatch(/oklch/);
    expect(floor['--cover-l-solid']).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('never touches error, success or warning colours', () => {
    for (const name of Object.keys(coverThemeProperties(theme, true))) expect(name).not.toMatch(/danger|error|success|warning|hotel/);
    const css = readFileSync(resolve(__dirname, '../src/styles/cover-theme.css'), 'utf8');
    const declared = [...css.matchAll(/(--jp-[a-z0-9-]+)\s*:/g)].map((m) => m[1]!);
    expect(new Set(declared)).toEqual(new Set([
      '--jp-accent', '--jp-accent-hover', '--jp-accent-text', '--jp-accent-solid', '--jp-accent-solid-hover', '--jp-on-accent',
      '--jp-accent-subtle', '--jp-accent-border', '--jp-focus-ring',
    ]));
  });

  it('maps the tokens only inside a themed element, never on :root, html or body, and not with more contrast asked', () => {
    const css = readFileSync(resolve(__dirname, '../src/styles/cover-theme.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const selectors = [...css.matchAll(/([^{}@]+)\{/g)].map((m) => m[1]!.trim()).filter((s) => !s.startsWith('media') && s !== '');
    for (const s of selectors) expect(s).toMatch(/\[data-cover-theme(-fade)?\]/);
    expect(css).not.toMatch(/:root|(^|[\s,])html[\s,{]|(^|[\s,])body[\s,{]/);
    expect(css).toMatch(/@media \(prefers-contrast: no-preference\) and \(forced-colors: none\)/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)/);
  });

  it('checks against the surfaces core.css really has (light and dark)', () => {
    const core = readFileSync(resolve(__dirname, '../src/styles/core.css'), 'utf8');
    const block = (re: RegExp): string => {
      const m = re.exec(core)!;
      const start = core.indexOf('{', m.index) + 1;
      return core.slice(start, core.indexOf('\n}', start));
    };
    const tokens = (text: string): string[] =>
      ['--jp-bg', '--jp-surface', '--jp-surface-raised'].map((t) => new RegExp(`${t}:\\s*(#[0-9a-f]{6});`).exec(text)![1]!);
    expect(new Set(tokens(block(/^:root\s*\{/m)))).toEqual(new Set(LIGHT_SURFACES));
    expect(new Set(tokens(block(/^\[data-theme="dark"\]\s*\{/m)))).toEqual(new Set(DARK_SURFACES));
  });
});
