import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SEARCH_PANEL_CSS } from '@/components/searchPanelStyles';
import { MARKER_PALETTE } from '@/modules/markerColors';

/**
 * Audit DS-02: the other contrast failures. The success green as a fill (done check under white: 2.22:1; progress
 * bar on the surface: 2.19:1), white glyphs on the yellow, cyan, orange and green day colours in the search results
 * (1.5-2.2:1) and white numbers on the red editor number before it is painted (3.55:1).
 * Fill / on-fill pairs themselves are checked by ui-fill-pairs.test.ts; this file checks the rules use them.
 */
const read = (p: string): string => readFileSync(resolve(__dirname, '..', p), 'utf8');
const core = read('src/styles/core.css');

function block(selector: RegExp): Record<string, string> {
  const m = selector.exec(core)!;
  const start = core.indexOf('{', m.index) + 1;
  const vars: Record<string, string> = {};
  for (const d of core.slice(start, core.indexOf('\n}', start)).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    vars[d[1]!] = d[2]!.trim();
  }
  return vars;
}
const light = block(/^:root\s*\{/m);
const themes = { light, dark: { ...light, ...block(/^\[data-theme="dark"\]\s*\{/m) } };

type RGB = [number, number, number];
function tok(theme: Record<string, string>, name: string): string {
  let v = theme[name];
  while (v?.startsWith('var(')) v = theme[/var\((--[a-z0-9-]+)/.exec(v)![1]!];
  if (!v) throw new Error(`${name} not defined`);
  return v.replace(/\/\*.*$/, '').trim();
}
function rgba(c: string): [number, number, number, number] {
  const hex = /^#([0-9a-f]{6})$/i.exec(c);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)).concat(1) as [number, number, number, number];
  const p = /^rgba?\(([^)]+)\)$/.exec(c)![1]!.split(',').map(Number);
  return [p[0]!, p[1]!, p[2]!, p[3] ?? 1];
}
const over = (fg: string, bg: RGB): RGB => {
  const [r, g, b, a] = rgba(fg);
  return [r * a + bg[0] * (1 - a), g * a + bg[1] * (1 - a), b * a + bg[2] * (1 - a)];
};
const lum = ([r, g, b]: RGB): number => {
  const f = (c: number): number => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
};
const ratio = (a: RGB, b: RGB): number => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};
const solid = (c: string): RGB => over(c, [0, 0, 0]);

const ruleBody = (css: string, selector: string): string => {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`${esc}\\s*\\{([^}]*)\\}`).exec(css);
  if (!m) throw new Error(`rule not found: ${selector}`);
  return m[1]!;
};

describe.each(Object.entries(themes))('success fill (%s)', (_name, t) => {
  it('the done check fills with --jp-success-fill and its ink --jp-on-success', () => {
    const body = ruleBody(read('src/styles/trip-edit-share.css'), '.te-check-item.is-done .te-check-mark');
    expect(body).toMatch(/background:\s*var\(--jp-success-fill\)/);
    expect(body).toMatch(/color:\s*var\(--jp-on-success\)/);
    expect(ratio(solid(tok(t, '--jp-on-success')), solid(tok(t, '--jp-success-fill')))).toBeGreaterThanOrEqual(3);
  });

  it('the progress bars fill with --jp-success-fill, >= 3:1 on every surface and on their track', () => {
    expect(ruleBody(read('src/styles/trip-view.css'), '.trip-card-progress > span')).toMatch(
      /background:\s*var\(--jp-success-fill\)/,
    );
    const fill = solid(tok(t, '--jp-success-fill'));
    for (const s of ['--jp-surface', '--jp-surface-raised', '--jp-bg']) {
      const surface = solid(tok(t, s));
      expect(ratio(fill, surface), s).toBeGreaterThanOrEqual(3);
      expect(ratio(fill, over(tok(t, '--jp-border-strong'), surface)), `track on ${s}`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('numbers and glyphs on day colours', () => {
  it('the editor number starts with the ink of marker 1, not white (3.55:1 on #ff3b30)', () => {
    const body = ruleBody(read('src/styles/trip-edit-activity.css'), '.te-num');
    expect(body).toMatch(/background:\s*var\(--jp-marker-1\)/);
    expect(body).toMatch(/(?:^|\s)color:\s*var\(--jp-marker-1-fg\)/);
  });

  it('a coloured search-result icon takes --marker-fg, never white', () => {
    const body = ruleBody(SEARCH_PANEL_CSS, '.result-icon.has-color');
    expect(body).not.toMatch(/color:\s*(?:white|#fff)/i);
    expect(body).toMatch(/color:\s*var\(--marker-fg/);
  });
});

describe('search results paint the day colour with its ink', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('every coloured icon gets the palette pair (fill and --marker-fg) from markerColors', async () => {
    window.history.pushState({}, '', '/PruebaMapJapan/kyoto.html');
    await import('@/components/SearchBar');
    const bar = document.createElement('search-bar') as HTMLElement & { activate(): Promise<void> };
    document.body.appendChild(bar);
    await bar.activate();
    vi.useFakeTimers();
    const input = bar.shadowRoot!.querySelector<HTMLInputElement>('.search-input')!;
    input.value = 'temple';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(200);
    const icons = [...bar.shadowRoot!.querySelectorAll<HTMLElement>('.result-icon.has-color')];
    expect(icons.length).toBeGreaterThan(0);
    for (const icon of icons) {
      const n = /^var\(--jp-marker-(\d)\)$/.exec(icon.style.getPropertyValue('background'))?.[1];
      expect(n, icon.style.cssText).toBeDefined();
      expect(Number(n)).toBeLessThanOrEqual(MARKER_PALETTE.length);
      expect(icon.style.getPropertyValue('--marker-fg')).toBe(`var(--jp-marker-${n}-fg)`);
    }
  });
});
