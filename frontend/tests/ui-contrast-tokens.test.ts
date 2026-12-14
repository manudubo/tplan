// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * WCAG contrast of the token pairs behind toasts, status messages and the directions icon (WP-01):
 * text needs 4.5:1 (1.4.3), the icon and its hover fill 3:1 (1.4.11), in light and dark.
 * The numbered map markers are NOT checked here: their colours are an owner decision (see PLAN.md, section 2).
 */
const css = readFileSync(resolve(__dirname, '../src/styles/core.css'), 'utf8');

function block(selector: RegExp): Record<string, string> {
  const m = selector.exec(css);
  if (!m) throw new Error(`block not found: ${selector}`);
  const start = css.indexOf('{', m.index) + 1;
  const end = css.indexOf('\n}', start);
  const vars: Record<string, string> = {};
  for (const d of css.slice(start, end).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) vars[d[1]!] = d[2]!.trim();
  return vars;
}

const light = block(/^:root\s*\{/m);
const darkOwn = block(/^\[data-theme="dark"\]\s*\{/m);
const dark = { ...light, ...darkOwn };

type RGBA = [number, number, number, number];

function resolveVar(theme: Record<string, string>, name: string): string {
  let v = theme[name];
  for (let i = 0; i < 5 && v && v.startsWith('var('); i++) v = theme[/var\((--[a-z0-9-]+)/.exec(v)![1]!];
  if (!v) throw new Error(`token ${name} not defined`);
  return v;
}

function parse(color: string): RGBA {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color);
  if (hex) {
    let h = hex[1]!;
    if (h.length === 3) h = [...h].map((c) => c + c).join('');
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
  }
  const rgba = /^rgba?\(([^)]+)\)$/.exec(color);
  if (rgba) {
    const p = rgba[1]!.split(',').map((x) => parseFloat(x));
    return [p[0]!, p[1]!, p[2]!, p[3] ?? 1];
  }
  throw new Error(`cannot parse ${color}`);
}

const over = (fg: RGBA, bg: RGBA): RGBA => [
  fg[0] * fg[3] + bg[0] * (1 - fg[3]),
  fg[1] * fg[3] + bg[1] * (1 - fg[3]),
  fg[2] * fg[3] + bg[2] * (1 - fg[3]),
  1,
];

function luminance([r, g, b]: RGBA): number {
  const f = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function ratio(a: RGBA, b: RGBA): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const themes = { light, dark } as const;

describe.each(Object.entries(themes))('contrast tokens (%s)', (_name, theme) => {
  const c = (token: string): RGBA => parse(resolveVar(theme, token));

  it.each([['--jp-surface'], ['--jp-surface-raised'], ['--jp-bg']])(
    'success text on its tint over %s is >= 4.5:1',
    (surface) => {
      const bg = over(c('--jp-success-subtle'), c(surface));
      expect(ratio(c('--jp-success-text'), bg)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each([['--jp-surface'], ['--jp-surface-raised'], ['--jp-bg']])(
    'info text on its tint over %s is >= 4.5:1',
    (surface) => {
      const bg = over(c('--jp-accent-subtle'), c(surface));
      expect(ratio(c('--jp-info-text'), bg)).toBeGreaterThanOrEqual(4.5);
    },
  );

  it.each([['--jp-danger'], ['--jp-danger-hover']])('text on a filled danger button (--jp-danger-fg) is >= 4.5:1 on %s', (fill) => {
    expect(ratio(c('--jp-danger-fg'), c(fill))).toBeGreaterThanOrEqual(4.5);
  });

  it('the skip link (white on --jp-accent-solid) is >= 4.5:1, WP-05 / D-13', () => {
    expect(ratio(c('--jp-white'), c('--jp-accent-solid'))).toBeGreaterThanOrEqual(4.5);
  });

  it('directions icon is >= 3:1 on the surface and under its hover glyph (--jp-directions-fg)', () => {
    expect(ratio(c('--jp-directions-icon'), c('--jp-surface'))).toBeGreaterThanOrEqual(3);
    expect(ratio(c('--jp-directions-fg'), c('--jp-directions-icon'))).toBeGreaterThanOrEqual(4.5);
  });
});

describe('contrast tokens are what the components read', () => {
  it('toast and status success/info text use the -text tokens, not the brand colours', () => {
    expect(css).not.toMatch(/\.toast--success\s*\{[^}]*color:\s*var\(--jp-success\)/);
    expect(css).not.toMatch(/\.status-msg--success\s*\{[^}]*color:\s*var\(--jp-success\)/);
    expect(css).not.toMatch(/\.toast--info\s*\{[^}]*color:\s*var\(--jp-accent\)/);
    expect(css).toMatch(/\.toast--info\s*\{[^}]*color:\s*var\(--jp-info-text\)/);
  });

  it('the skip link fills with --jp-accent-solid, not --jp-accent (white on the dark accent is 3.65:1)', () => {
    expect(css).toMatch(/\.skip-link\s*\{[^}]*background:\s*var\(--jp-accent-solid\)/);
  });

  it('the directions icon uses --jp-directions-icon', () => {
    expect(css).toMatch(/\.legend-action-btn\.directions\s*\{\s*color:\s*var\(--jp-directions-icon\)/);
    expect(css).toMatch(/\.popup-link\.directions\s*\{\s*color:\s*var\(--jp-directions-icon\)/);
  });
});
