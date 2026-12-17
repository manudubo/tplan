// @vitest-environment node
// WCAG 2.4.11 (focus not obscured) in the trip creation flow, the editor and the trip page
// (docs/design/ux-ronda-4/heuristica-wcag22.md): what is fixed or sticky at the bottom edge is reserved in scroll-padding,
// so a control that takes focus scrolls clear of it.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (f: string): string => readFileSync(resolve(__dirname, '../src', f), 'utf8');

describe('editor: the Plan | Map switch (E-01)', () => {
  const css = read('styles/trip-edit.css');
  it('on a phone, while the switch shows, scroll-padding-bottom adds its height to the bottom bar and the keyboard', () => {
    const phone = css.slice(css.indexOf('@media (max-width: 639px) {\n  body:has(.te:is([data-step="route"]'));
    const block = phone.slice(0, phone.indexOf('\n}\n'));
    const m = /html:not\(\.te-sheet-on\):has\(\.te:is\(\[data-step="route"\], \[data-step="city"\], \[data-step="trip"\]\)\) \{\s*scroll-padding-bottom: calc\(([^;]*)\);/.exec(block);
    expect(m, 'scroll-padding rule for the switch').not.toBeNull();
    for (const v of ['--jp-bottomnav-h', '--jp-safe-bottom', '--jp-kb', '58px']) expect(m![1]).toContain(v);
  });
  it('the reserved height still matches the switch: 44px targets and a 12px float', () => {
    const tabs = css.slice(css.indexOf('.te-tabs {'), css.indexOf('}', css.indexOf('.te-tabs {')));
    expect(tabs).toContain('+ 12px)');
    expect(css).toMatch(/\.te-tab \{[^}]*min-height: 44px;/);
  });
});
