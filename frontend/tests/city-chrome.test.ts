// @vitest-environment node
// The city band of the phone editor (docs/design/ux-redesign-v2/12-editor-phone-chrome.md): the day is named once, City details
// says its dates and length while closed, and the disclosures are buttons with aria-expanded.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { dayHeading, cityDetailsSummary } from '@/pages/trip-edit/views/cityView';

describe('dayHeading', () => {
  it('does not say "Day 2" twice', () => {
    expect(dayHeading({ label: 'Day 2', number: 2 })).toBe('Day 2');
    expect(dayHeading({ label: 'Día 3', number: 3 })).toBe('Día 3');
  });
  it('adds the number to a label that does not say it', () => {
    expect(dayHeading({ label: 'Sun 22 Feb', number: 1 })).toBe('Sun 22 Feb · Day 1');
    expect(dayHeading({ label: 'Temples', number: 2 })).toBe('Temples · Day 2');
    expect(dayHeading({ label: 'Day 5', number: 2 })).toBe('Day 5 · Day 2');
  });
});

describe('cityDetailsSummary', () => {
  it('shows the range and the number of days', () => {
    expect(cityDetailsSummary('2026-02-22', '2026-02-26')).toMatch(/22.*26.*, 5 days$/);
  });
  it('says so when there are no dates', () => {
    expect(cityDetailsSummary(null, null)).toBe('Dates not set yet');
  });
});

describe('city view source', () => {
  const src = readFileSync(resolve(__dirname, '../src/pages/trip-edit/views/cityView.ts'), 'utf8');
  it('has no <details> disclosure and keeps the dates only inside City details', () => {
    expect(src).not.toMatch(/h\('details'/);
    expect(src).not.toContain('    datesRow,\n    cityDetails,');
  });
});
