// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * The trip view prints as a pocket itinerary (EXPORT-01): no chrome, every day kept, no day split
 * across pages. jsdom does not paginate, so this guards the stylesheet text, not the layout.
 */
const css = readFileSync(resolve(__dirname, '../src/styles/print.css'), 'utf8');

function printBlocks(): string[] {
  const out: string[] = [];
  let from = 0;
  for (;;) {
    const at = css.indexOf('@media print', from);
    if (at < 0) return out;
    let depth = 0;
    let i = css.indexOf('{', at);
    const start = i;
    for (; i < css.length; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}' && --depth === 0) break;
    }
    out.push(css.slice(start, i + 1));
    from = i;
  }
}

describe('@media print', () => {
  const blocks = printBlocks();
  const print = blocks.join('\n');
  const hideList = /([^{}]+)\{[^}]*display:\s*none\s*!important/.exec(print)?.[1] ?? '';

  it('has a single print block', () => {
    expect(blocks).toHaveLength(1);
  });

  it.each([
    'travel-nav', 'search-bar', '.trip-actions', '.map-container', '.day-selector', '.dest-tabs',
    '.leaflet-control-container', '.legend-action-btn', '.widgets-section', '#toast-container',
  ])('hides %s', (selector) => {
    expect(hideList).toContain(selector);
  });

  it('keeps a day and an activity in one piece', () => {
    expect(print).toMatch(/\.day-group\s*\{[^}]*break-inside:\s*avoid/);
    expect(print).toMatch(/\.legend-item\s*\{[^}]*break-inside:\s*avoid/);
  });

  it('prints days the on-screen filter hid, and never hides days or activities', () => {
    expect(print).toMatch(/\.day-group\[hidden\]\s*\{[^}]*display:\s*block\s*!important/);
    expect(hideList).not.toMatch(/\.day-group\b|\.legend-item\b|\.legend-grid\b/);
  });

  it('prints black on white whatever the theme', () => {
    expect(print).toMatch(/html,\s*body\s*\{[^}]*background:\s*#fff\s*!important/);
  });
});
