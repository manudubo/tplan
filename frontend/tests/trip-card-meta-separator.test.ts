// @vitest-environment node
// The counts under a trip's dates ("5 cities · 14 days · 12 places") are separated by a dot BETWEEN items only: a dot on
// the first item dangled at the start of the line when the counts wrapped (seen at 360 px).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, '../src/styles/dashboard.css'), 'utf8');

describe('trip card counts separator', () => {
  it('draws the dot only on items that follow another item', () => {
    expect(css).toMatch(/\.trip-card-meta li \+ li::before\s*\{[^}]*content:\s*'\\00b7'/);
    expect(css).not.toMatch(/\.trip-card-meta li::before/);
  });

  it('puts the counts on their own line under the dates', () => {
    expect(css).toMatch(/\.trip-card-line \.trip-card-meta\s*\{\s*flex:\s*1 0 100%/);
  });
});
