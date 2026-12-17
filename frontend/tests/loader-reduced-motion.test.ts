// @vitest-environment node
// UX-22 / C-04 (docs/design/ux-ronda-4/heuristica-wcag22.md): with prefers-reduced-motion the loading bar no longer moves, so the
// loader shows its words instead of a frozen bar. Every .loader carries those words.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const src = (f: string): string => readFileSync(resolve(__dirname, '../src', f), 'utf8');

describe('loader with reduced motion (UX-22)', () => {
  it('core.css shows the words and hides the bar under reduce', () => {
    const css = src('styles/core.css');
    const at = css.lastIndexOf('@media (prefers-reduced-motion: reduce) {');
    const block = css.slice(at, css.indexOf('\n}\n', at));
    expect(block).toContain('.loader::before { display: none; }');
    expect(block).toMatch(/\.loader > \.sr-only \{[^}]*position: static;[^}]*clip: auto;/);
  });
  it('every loader the trip page and the widgets draw has its words inside', () => {
    for (const f of ['modules/cityFeed.ts', 'modules/tripWeather.ts']) {
      const s = src(f);
      expect(s, f).toMatch(/el\('div', 'loader'\)[\s\S]{0,200}el\('span', 'sr-only'/);
    }
    const widgets = src('modules/widgets.ts');
    const loaders = widgets.match(/<div class="loader"[^>]*>/g) ?? [];
    expect(loaders.length).toBeGreaterThan(0);
    expect(widgets.match(/<div class="loader" role="status"><span class="sr-only">/g)?.length).toBe(loaders.length);
  });
});
