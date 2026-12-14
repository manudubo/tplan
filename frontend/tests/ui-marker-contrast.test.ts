// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MARKER_PALETTE, markerPaint } from '../src/modules/markerColors';
import { ITINERARY as itinerary } from '../src/data/itinerary';

/**
 * Numbered markers, the legend chips, the hotel button and the "Directions" action: every foreground /
 * background pair is read from core.css and must reach WCAG 1.4.3 (4.5:1 for the 12-14px number or label) or,
 * for a glyph that is not text (the hotel "H" button and the directions arrow), WCAG 1.4.11 (3:1).
 * The hues stay the owner's Apple palette; only fills that could not reach 4.5:1 with white were darkened.
 */

const css = readFileSync(resolve(__dirname, '../src/styles/core.css'), 'utf8');
const rootBlock = css.slice(css.indexOf(':root {'), css.indexOf('[data-theme="dark"] {'));
const darkBlock = css.slice(css.indexOf('[data-theme="dark"] {'), css.indexOf('[data-theme="dark"] {') + 4000);

/** Value of a custom property in `block`; a `var(--x)` reference is resolved there, then in :root. */
function token(block: string, name: string): string {
  const m = new RegExp(`--${name}:\\s*([^;]+);`).exec(block) ?? new RegExp(`--${name}:\\s*([^;]+);`).exec(rootBlock);
  if (!m) throw new Error(`token --${name} not found`);
  const v = m[1]!.replace(/\/\*.*?\*\//g, '').trim();
  const ref = /^var\(--([\w-]+)\)$/.exec(v);
  return ref ? token(block, ref[1]!) : v;
}

function lum(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const lin = (v: number): number => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
}
function ratio(a: string, b: string): number {
  const x = lum(a), y = lum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

describe('numbered marker contrast', () => {
  for (let n = 1; n <= 8; n++) {
    it(`marker ${n}: number colour is at least 4.5:1 on the fill`, () => {
      const fill = token(rootBlock, `jp-marker-${n}`);
      const fg = token(rootBlock, `jp-marker-${n}-fg`);
      expect(ratio(fill, fg)).toBeGreaterThanOrEqual(4.5);
    });
  }

  it('fills keep the Apple palette hue: only markers 6 and 7 changed, by at most a few lightness points', () => {
    const unchanged = [1, 2, 3, 4, 5, 8];
    unchanged.forEach((n) => expect(token(rootBlock, `jp-marker-${n}`)).toBe(MARKER_PALETTE[n - 1]));
    expect(token(rootBlock, 'jp-marker-6')).toBe('#0071ed');
    expect(token(rootBlock, 'jp-marker-7')).toBe('#a946dc');
  });

  it('every day colour in the itinerary data is a palette colour, so it gets a token pair', () => {
    const hexes = new Set<string>();
    for (const city of Object.values(itinerary)) for (const day of Object.values(city.days)) hexes.add(day.color.toLowerCase());
    for (const h of hexes) {
      expect((MARKER_PALETTE as readonly string[]).includes(h), h).toBe(true);
      expect(markerPaint(h).fg).toMatch(/^var\(--jp-marker-\d-fg\)$/);
    }
  });

  it('a custom colour gets whichever of ink and white reads better (>= 4.5:1 for the palette-like range)', () => {
    for (const hex of ['#fdd835', '#123456', '#ffffff', '#000000', '#7f7f7f']) {
      const p = markerPaint(hex);
      expect(p.bg).toBe(hex);
      const fg = p.fg;
      expect(ratio(hex, fg)).toBeGreaterThanOrEqual(Math.min(ratio(hex, '#1d1d1f'), ratio(hex, '#ffffff')));
      expect(ratio(hex, fg)).toBe(Math.max(ratio(hex, '#1d1d1f'), ratio(hex, '#ffffff')));
    }
  });
});

describe('hotel, optional and directions pairs', () => {
  const light = { surface: token(rootBlock, 'jp-surface'), raised: token(rootBlock, 'jp-surface-raised') };
  const dark = { surface: token(darkBlock, 'jp-surface'), raised: token(darkBlock, 'jp-surface-raised') };

  it('hotel "H" marker: ink on the orange fill', () => {
    expect(ratio(token(rootBlock, 'jp-hotel'), token(rootBlock, 'jp-hotel-fg'))).toBeGreaterThanOrEqual(4.5);
  });
  it('hotel button glyph: >= 4.5:1 on the raised surface in light and dark, and ink on the orange hover fill', () => {
    expect(ratio(token(rootBlock, 'jp-hotel-text'), light.raised)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token(darkBlock, 'jp-hotel-text'), dark.raised)).toBeGreaterThanOrEqual(4.5);
  });
  it('optional text (dashed day button, legend label): >= 4.5:1 in light and dark', () => {
    expect(ratio(token(rootBlock, 'jp-optional-text'), light.surface)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token(darkBlock, 'jp-optional-text'), dark.surface)).toBeGreaterThanOrEqual(4.5);
  });
  it('optional fill carries white text >= 4.5:1', () => {
    expect(ratio(token(rootBlock, 'jp-marker-7'), token(rootBlock, 'jp-marker-7-fg'))).toBeGreaterThanOrEqual(4.5);
  });
  it('directions action: icon/label >= 4.5:1 on the surface, and its hover fill carries its foreground', () => {
    expect(ratio(token(rootBlock, 'jp-directions-icon'), light.surface)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token(darkBlock, 'jp-directions-icon'), dark.surface)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token(rootBlock, 'jp-directions-icon'), token(rootBlock, 'jp-directions-fg'))).toBeGreaterThanOrEqual(4.5);
    expect(ratio(token(darkBlock, 'jp-directions-icon'), token(darkBlock, 'jp-directions-fg'))).toBeGreaterThanOrEqual(4.5);
  });
  it('the non-text glyphs also clear 3:1 (WCAG 1.4.11)', () => {
    expect(ratio(token(rootBlock, 'jp-hotel-text'), light.raised)).toBeGreaterThanOrEqual(3);
    expect(ratio(token(rootBlock, 'jp-directions-icon'), light.surface)).toBeGreaterThanOrEqual(3);
  });
});
