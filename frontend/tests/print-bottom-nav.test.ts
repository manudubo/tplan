// @vitest-environment node
// The bottom bar is screen-only chrome: print.css hides it and drops the room it reserves.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const css = readFileSync(resolve(__dirname, '../src/styles/print.css'), 'utf8');

describe('print.css and the bottom bar', () => {
  it('hides bottom-nav on paper', () => {
    const start = css.indexOf('/* Chrome that is useless on paper */');
    const hide = css.slice(start, css.indexOf('display: none !important;', start));
    expect(hide).toMatch(/\bbottom-nav\b/);
  });
  it('removes the bottom padding the bar reserves', () => {
    expect(css).toMatch(/html, body \{[^}]*padding-bottom: 0 !important/);
  });
});
