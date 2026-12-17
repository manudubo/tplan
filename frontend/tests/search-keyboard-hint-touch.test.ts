// @vitest-environment node
// UX-16 / C-03 (docs/design/ux-ronda-4/heuristica-wcag22.md): the search panel's key hints (arrows, Enter, Esc) are hidden on a
// touch-only device, where there are no such keys.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('search key hints on touch (UX-16)', () => {
  it('a touch-only media query hides .keyboard-hint', () => {
    const css = readFileSync(resolve(__dirname, '../src/components/searchPanelStyles.ts'), 'utf8');
    expect(css).toMatch(/@media \(hover: none\) and \(pointer: coarse\) \{\s*\.keyboard-hint \{ display: none; \}\s*\}/);
  });
});
