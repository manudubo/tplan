import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { highlightMatch } from '@/modules/highlight';
import { SEARCH_PANEL_CSS } from '@/components/searchPanelStyles';

/**
 * Fill / on-fill pairs (audit DS-01, rule "todo *-fill tiene su on-*"): every fill token in core.css,
 * `--jp-<role>-solid` or `--jp-<role>-fill` and their `-hover`, has its ink `--jp-on-<role>` declared in BOTH
 * themes, and the ink reaches WCAG AA (4.5:1, 1.4.3) on every fill of its role, in light and in dark.
 * The stylesheets must then use the pair together: a rule that fills with a fill token and sets a text colour
 * sets the matching ink, and no rule puts white (or an ink) on the text accent `--jp-accent`, which in dark is
 * the light #8fabe8 (white on it: 2.29:1).
 */
const root = resolve(__dirname, '..');
const css = readFileSync(resolve(root, 'src/styles/core.css'), 'utf8');

function block(selector: RegExp): Record<string, string> {
  const m = selector.exec(css);
  if (!m) throw new Error(`block not found: ${selector}`);
  const start = css.indexOf('{', m.index) + 1;
  const end = css.indexOf('\n}', start);
  const vars: Record<string, string> = {};
  for (const d of css.slice(start, end).matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) vars[d[1]!] = d[2]!.trim();
  return vars;
}

const lightOwn = block(/^:root\s*\{/m);
const darkOwn = block(/^\[data-theme="dark"\]\s*\{/m);
const themes = { light: lightOwn, dark: { ...lightOwn, ...darkOwn } } as const;

function resolveVar(theme: Record<string, string>, name: string): string {
  let v = theme[name];
  for (let i = 0; i < 5 && v && v.startsWith('var('); i++) v = theme[/var\((--[a-z0-9-]+)/.exec(v)![1]!];
  if (!v) throw new Error(`token ${name} not defined`);
  return v;
}

function rgb(color: string): [number, number, number] {
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color);
  if (!hex) throw new Error(`a fill or an ink must be an opaque hex colour, got ${color}`);
  let h = hex[1]!;
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function luminance(color: string): number {
  const f = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = rgb(color);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

const FILL = /^--jp-([a-z0-9-]+?)-(?:solid|fill)(?:-hover)?$/;
const allNames = new Set([...Object.keys(lightOwn), ...Object.keys(darkOwn)]);
const fills = [...allNames].filter((n) => FILL.test(n)).sort();
const roleOf = (fill: string): string => FILL.exec(fill)![1]!;
const inks = [...allNames].filter((n) => n.startsWith('--jp-on-')).sort();

describe('fill / on-fill token pairs', () => {
  it('finds the pairs (the accent fill at least): the rule is not checked against nothing', () => {
    expect(fills).toContain('--jp-accent-solid');
    expect(fills).toContain('--jp-accent-solid-hover');
  });

  it.each(fills)('%s has its ink --jp-on-<role> declared in light and in dark', (fill) => {
    const ink = `--jp-on-${roleOf(fill)}`;
    expect(lightOwn[ink], `${ink} in :root`).toBeDefined();
    expect(darkOwn[ink], `${ink} in [data-theme="dark"]`).toBeDefined();
  });

  it.each(inks)('%s is the ink of at least one fill', (ink) => {
    const role = ink.slice('--jp-on-'.length);
    expect(fills.some((f) => roleOf(f) === role)).toBe(true);
  });

  describe.each(Object.entries(themes))('%s theme', (_name, theme) => {
    it.each(fills)('the ink on %s is >= 4.5:1', (fill) => {
      const ink = resolveVar(theme, `--jp-on-${roleOf(fill)}`);
      expect(ratio(ink, resolveVar(theme, fill))).toBeGreaterThanOrEqual(4.5);
    });
  });
});

// ---------------------------------------------------------------------------
// The stylesheets use the pairs

function walk(dir: string): string[] {
  return readdirSync(resolve(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  );
}

const sources = [
  ...walk('src').filter((f) => (f.endsWith('.css') || f.endsWith('.ts')) && !f.endsWith('.test.ts')),
  ...readdirSync(root).filter((f) => f.endsWith('.html')),
];

interface Rule { file: string; body: string }
const rules: Rule[] = sources.flatMap((file) => {
  const text = readFileSync(resolve(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  return [...text.matchAll(/\{([^{}]*)\}/g)].map((m) => ({ file, body: m[1]! }));
});

const decl = (body: string, prop: string): string | null => {
  const m = new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`).exec(body);
  return m ? m[1]!.replace(/\s*!important$/, '').trim() : null;
};
const LIGHT_INK = /^(?:var\(--jp-white\)|var\(--jp-on-[a-z0-9-]+\)|#fff(?:fff)?|white)$/i;

describe('stylesheets paint with the pairs', () => {
  it('scans the stylesheets, the component styles and the pages', () => {
    expect(rules.length).toBeGreaterThan(500);
  });

  it('no rule puts white or an ink on the text accent --jp-accent (2.29:1 in dark)', () => {
    const bad = rules.filter(({ body }) => {
      const bg = decl(body, 'background(?:-color)?');
      const color = decl(body, 'color');
      return bg === 'var(--jp-accent)' && color !== null && LIGHT_INK.test(color);
    });
    expect(bad.map((r) => `${r.file}: {${r.body.trim()}}`)).toEqual([]);
  });

  it('a rule that fills with a fill token and sets a text colour uses that fill\'s ink', () => {
    const bad = rules.filter(({ body }) => {
      const bg = decl(body, 'background(?:-color)?');
      const color = decl(body, 'color');
      const fill = bg ? /^var\((--jp-[a-z0-9-]+)\)$/.exec(bg)?.[1] : undefined;
      if (!fill || !FILL.test(fill) || color === null) return false;
      return color !== `var(--jp-on-${roleOf(fill)})`;
    });
    expect(bad.map((r) => `${r.file}: {${r.body.trim()}}`)).toEqual([]);
  });

  it('the search highlight is a class, not white on the accent written inline', () => {
    const div = document.createElement('div');
    div.appendChild(highlightMatch('Kyoto Station', 'kyo'));
    const mark = div.querySelector('mark')!;
    expect(mark.className).toBe('search-hl');
    expect(mark.getAttribute('style')).toBeNull();
    const rule = /\.search-hl\s*\{([^}]*)\}/.exec(SEARCH_PANEL_CSS)?.[1] ?? '';
    expect(decl(rule, 'color')).toBe('var(--jp-accent-text)');
    expect(decl(rule, 'background')).toBe('var(--jp-accent-subtle)');
  });
});

describe.each(Object.entries(themes))('search highlight contrast (%s)', (_name, theme) => {
  it('accent text on the accent tint, also on a selected row (two tints), is >= 4.5:1', () => {
    const [r, g, b, a] = /rgba\(([^)]+)\)/.exec(resolveVar(theme, '--jp-accent-subtle'))![1]!.split(',').map(Number) as [
      number, number, number, number,
    ];
    for (const surface of ['--jp-surface', '--jp-surface-raised']) {
      let bg = rgb(resolveVar(theme, surface));
      for (let layer = 0; layer < 2; layer++) {
        bg = [r * a + bg[0] * (1 - a), g * a + bg[1] * (1 - a), b * a + bg[2] * (1 - a)].map(Math.round) as typeof bg;
        const hex = `#${bg.map((c) => c.toString(16).padStart(2, '0')).join('')}`;
        expect(ratio(resolveVar(theme, '--jp-accent-text'), hex)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});
