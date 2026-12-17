// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Findings of the round 4 heuristic and WCAG 2.2 review in the landing, demo, dashboard, profile and recovery views
// (docs/design/ux-ronda-4/heuristica-wcag22.md). One describe per finding, each failing without its fix.
const src = (f: string) => readFileSync(resolve(__dirname, '..', f), 'utf8');

/** The body of the first rule whose selector line is exactly `selector {`. */
function rule(css: string, selector: string): string {
  const at = css.search(new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{`));
  expect(at, `${selector} not found`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', at);
  return css.slice(open + 1, css.indexOf('\n}', open));
}

describe('C-02: the fixed bottom bar never hides the focused control (WCAG 2.4.11)', () => {
  it('html reserves the bar height at the bottom of the scroll area on every page', () => {
    expect(rule(src('src/styles/core.css'), 'html')).toMatch(/scroll-padding-bottom: calc\(var\(--jp-bottomnav-h, 0px\) \+ var\(--jp-space-4\)\);/);
  });
});

describe('C-03 / UX-16: no keyboard shortcuts on a touch screen', () => {
  it('the search hint (arrows, Enter, Esc) is hidden where the primary pointer is a finger', () => {
    const css = src('src/components/searchPanelStyles.ts');
    expect(css).toMatch(/@media \(hover: none\) and \(pointer: coarse\) \{\s*\.keyboard-hint \{ display: none; \}\s*\}/);
  });
});
