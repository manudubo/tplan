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

describe('create-trip sheet: the sticky "Create trip" row (N-02)', () => {
  const css = read('styles/dashboard.css');
  it('the scrolling body of the sheet reserves the row in scroll-padding-bottom, not only the error message', () => {
    const m = /\.jp-sheet__body:has\(#create-trip-form\) \{ scroll-padding-bottom: calc\(([^;]*)\); \}/.exec(css);
    expect(m, 'scroll-padding on the sheet body').not.toBeNull();
    expect(m![1]).toContain('84px');
    expect(m![1]).toContain('safe-area-inset-bottom');
    expect(css).toMatch(/\.create-trip-actions \{\s*position: sticky;\s*bottom: 0;/);
  });
  it('the sheet body is the element that scrolls', () => {
    const sheet = read('styles/sheet.css');
    const body = sheet.slice(sheet.indexOf('.jp-sheet__body {'), sheet.indexOf('}', sheet.indexOf('.jp-sheet__body {')));
    expect(body).toContain('overflow-y: auto');
  });
});

describe('trip page: the bottom bar (C-02)', () => {
  it('trip.html reserves the bottom bar and the home indicator in scroll-padding-bottom', () => {
    const css = read('styles/trip-view.css');
    const m = /html:has\(#trip-card\) \{ scroll-padding-bottom: calc\(([^;]*)\); \}/.exec(css);
    expect(m, 'scroll-padding on the trip page').not.toBeNull();
    for (const v of ['--jp-bottomnav-h', '--jp-safe-bottom']) expect(m![1]).toContain(v);
    const html = readFileSync(resolve(__dirname, '../trip.html'), 'utf8');
    expect(html).toContain('id="trip-card"');
    expect(html).toContain('<travel-nav'); // the top bar adds the one <bottom-nav> (components/Navbar.ts)
  });
});

describe('editor: the focus of a place name (E-08)', () => {
  const css = read('styles/trip-edit-activity.css');
  it('does not remove the outline and draws the app focus ring', () => {
    const focus = css.slice(css.indexOf('.te-act-name:focus {'), css.indexOf('}', css.indexOf('.te-act-name:focus {')));
    expect(focus).not.toContain('outline: none');
    expect(css).toMatch(/\.te-act-name:focus-visible \{ outline: var\(--jp-focus-ring\);/);
  });
});
