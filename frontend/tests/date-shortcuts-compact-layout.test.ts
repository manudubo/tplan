// UX-03: in the create dialog (the compact layout) the length shortcuts wrapped into a ragged second line at 390 px: five
// buttons of different widths in a wrapping flex row. They are now four equal columns of one row, one height, and "Pick dates"
// starts its own row. jsdom has no layout: this pins the structure and the rules; the geometry is checked by
// tests/e2e/create-dates-390.spec.ts (written, not run here) and the screenshots of the UI review.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { dateShortcuts } from '@/modules/dateShortcuts';

const css = readFileSync(resolve(__dirname, '..', 'src/styles/quickDates.css'), 'utf8');
const rule = (selector: string): string => {
  const at = css.indexOf(`${selector} {`);
  return at < 0 ? '' : css.slice(at, css.indexOf('}', at) + 1);
};

function build(panel: boolean): HTMLElement {
  const start = document.createElement('input');
  const end = document.createElement('input');
  start.type = 'date';
  end.type = 'date';
  const p = document.createElement('div');
  p.id = 'trip-date-fields';
  return dateShortcuts({ start, end, now: () => new Date(2027, 2, 1), ...(panel ? { panel: p } : {}) });
}

describe('the compact date shortcuts (create dialog)', () => {
  it('the lengths row holds the four lengths and Pick dates, marked for the grid', () => {
    const root = build(true);
    expect(root.classList.contains('qd--compact')).toBe(true);
    const row = root.querySelector('.qd-lengths')!;
    expect(row).not.toBeNull();
    expect(Array.from(row.querySelectorAll('.qd-chip')).map((b) => b.textContent)).toEqual(['3 days', '5 days', '1 week', '2 weeks', 'Pick dates']);
    expect(row.lastElementChild?.classList.contains('qd-pick')).toBe(true);
  });

  it('four equal columns, one height per row, a wrapped label centred; Pick dates on its own row at the start', () => {
    expect(rule('.qd--compact .qd-lengths')).toContain('grid-template-columns: repeat(4, minmax(0, 1fr))');
    const chip = rule('.qd--compact .qd-lengths .qd-chip');
    expect(chip).toContain('white-space: normal');
    expect(chip).toContain('text-align: center');
    expect(chip).toContain('min-width: 0');
    const pick = rule('.qd--compact .qd-lengths .qd-pick');
    expect(pick).toContain('grid-column: 1 / -1');
    expect(pick).toContain('justify-self: start');
    // Every chip keeps the 44 px target and the square corners of .qd-chip / .btn.
    expect(rule('.qd-chip')).toContain('min-height: 44px');
    expect(css).not.toMatch(/border-radius:\s*[1-9]/);
  });

  it('the editor\'s layout (no panel) is left as it was', () => {
    const root = build(false);
    expect(root.classList.contains('qd--compact')).toBe(false);
    expect(root.querySelector('.qd-lengths')).toBeNull();
  });
});
