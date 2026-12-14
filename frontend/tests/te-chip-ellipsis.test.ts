// @vitest-environment node
// Place-row chips (Option A, General area, Note) shrink with an ellipsis in the compact row instead of being
// cut mid-letter, and carry their full text in a title.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(__dirname, '../src/styles/trip-edit-activity.css'), 'utf8');
const row = readFileSync(resolve(__dirname, '../src/pages/trip-edit/views/activityRow.ts'), 'utf8');

describe('place-row chips', () => {
  it('the compact row lets a chip shrink and end in an ellipsis', () => {
    const rule = /\.te-tag \{([^}]*)\}/.exec(css.slice(css.indexOf('@container te-acts (max-width: 479px)')))![1]!;
    expect(rule).toContain('min-width: 0');
    expect(rule).toContain('overflow: hidden');
    expect(rule).toContain('text-overflow: ellipsis');
  });
  it('every chip is built with its full text as title', () => {
    expect(row).toMatch(/const chip = .*title: text/);
    expect(row).not.toMatch(/h\('span', \{ class: 'te-tag[ ']/);
  });
});
