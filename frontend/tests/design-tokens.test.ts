// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * RATCHET guard for the design tokens: in every stylesheet of src/styles/ the number of
 *  - distinct `font-size` literals (14px, 0.9rem, clamp(...); values made only of var(...) do not count),
 *  - distinct `z-index` literals (1000, 3000; var(...) values do not count),
 *  - `transition: all` / `transition-property: all` occurrences
 * can only go DOWN. A count that GROWS fails: reuse an existing size / layer, or add a token
 * (custom property) instead of a new literal, and name the properties in `transition`.
 *
 * A count that DROPS does not fail the build (dead CSS being deleted is welcome); it logs a warning and
 * the "lower the stored number" test fails only when you opt in with CHECK_DESIGN_TOKENS_STRICT=1.
 * To lower the numbers after a cleanup, run
 *   UPDATE_DESIGN_TOKENS=1 npx vitest run tests/design-tokens.test.ts
 * from frontend/ (it rewrites tests/design-tokens.json with the measured counts, never raising a number
 * unless UPDATE_DESIGN_TOKENS=force) and commit the JSON.
 * The stored numbers are the baseline before the UI modernization.
 */

const STYLES = resolve(__dirname, '..', 'src', 'styles');
const STORE = join(__dirname, 'design-tokens.json');

type Metric = 'fontSizes' | 'zIndexes' | 'transitionAll';
type Counts = Record<Metric, number>;
type Store = Record<string, Counts>;

const METRICS: Metric[] = ['fontSizes', 'zIndexes', 'transitionAll'];
const WHAT: Record<Metric, string> = {
  fontSizes: 'distinct font-size literals',
  zIndexes: 'distinct z-index literals',
  transitionAll: '`transition: all` occurrences',
};

const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');
const norm = (v: string): string => v.trim().replace(/\s*!important$/i, '').replace(/\s+/g, ' ').toLowerCase();

/** The values of every `prop: value` declaration (a literal is anything that is not just var(...)). */
function values(css: string, prop: string): string[] {
  const re = new RegExp(`(?:^|[;{\\s])${prop}\\s*:\\s*([^;}]+)`, 'gi');
  return [...css.matchAll(re)].map((m) => norm(m[1]!));
}

function measureCss(source: string): Counts {
  const css = stripComments(source);
  const literal = (v: string): boolean => !/^var\([^)]*\)$/.test(v);
  const fontSizes = new Set(values(css, 'font-size').filter(literal));
  const zIndexes = new Set(values(css, 'z-index').filter(literal));
  const transitionAll = [
    ...values(css, 'transition').filter((v) => v.split(',').some((part) => part.trim().split(' ')[0] === 'all')),
    ...values(css, 'transition-property').filter((v) => v.split(',').some((part) => part.trim() === 'all')),
  ].length;
  return { fontSizes: fontSizes.size, zIndexes: zIndexes.size, transitionAll };
}

const sheets = readdirSync(STYLES).filter((n) => n.endsWith('.css')).sort();
const measured: Store = Object.fromEntries(sheets.map((n) => [n, measureCss(readFileSync(join(STYLES, n), 'utf8'))]));

const update = process.env['UPDATE_DESIGN_TOKENS'];
if (update === '1' || update === 'force') {
  const previous = JSON.parse(readFileSync(STORE, 'utf8')) as Store;
  const next: Store = {};
  for (const [name, counts] of Object.entries(measured)) {
    next[name] = Object.fromEntries(
      METRICS.map((m) => [m, update === 'force' ? counts[m] : Math.min(counts[m], previous[name]?.[m] ?? counts[m])]),
    ) as Counts;
  }
  writeFileSync(STORE, `${JSON.stringify(next, null, 2)}\n`);
}

const stored = JSON.parse(readFileSync(STORE, 'utf8')) as Store;
const strict = process.env['CHECK_DESIGN_TOKENS_STRICT'] === '1';

describe('design tokens ratchet', () => {
  it('every stylesheet has a stored baseline', () => {
    expect(Object.keys(stored).sort(), 'add the new stylesheet to tests/design-tokens.json (UPDATE_DESIGN_TOKENS=force)').toEqual(
      expect.arrayContaining(sheets),
    );
  });

  for (const name of sheets) {
    for (const metric of METRICS) {
      const count = measured[name]![metric];
      const limit = stored[name]?.[metric] ?? 0;
      it(`${name}: ${count} ${WHAT[metric]} (allowed ${limit})`, () => {
        expect(
          count,
          `${name} now has ${count} ${WHAT[metric]}, more than the ${limit} allowed. Reuse an existing value / a design token (custom property) ` +
            `instead of a new literal${metric === 'transitionAll' ? ', and list the properties in transition' : ''}.`,
        ).toBeLessThanOrEqual(limit);
        if (count < limit) {
          const hint = `${name} dropped to ${count} ${WHAT[metric]} (stored ${limit}). Lower it so it cannot grow back: ` +
            'UPDATE_DESIGN_TOKENS=1 npx vitest run tests/design-tokens.test.ts (in frontend/) and commit tests/design-tokens.json.';
          if (strict) expect(count, hint).toBe(limit);
          else console.warn(hint);
        }
      });
    }
  }
});

describe('design tokens scanner', () => {
  it('counts distinct literals, not occurrences, and ignores var() and comments', () => {
    const css = `
      a { font-size: 14px; } b { font-size:14px } c { font-size: 0.9rem !important; }
      d { font-size: var(--fs-sm); } /* e { font-size: 99px } */
      f { font-size: clamp(20px, 4vw, 26px); }
      g { z-index: 10; } h { z-index: 10 } i { z-index: var(--z-modal); } j { z-index: -1; }
    `;
    expect(measureCss(css)).toEqual({ fontSizes: 3, zIndexes: 2, transitionAll: 0 });
  });

  it('counts every transition: all, also inside lists, but not named properties', () => {
    const css = `
      a { transition: all .2s ease; } b { transition: all 0.2s, opacity 1s; } c { transition-property: all; }
      d { transition: opacity .2s, all-nothing 1s; } e { transition: transform .2s; } f { transition: color .2s all; }
    `;
    expect(measureCss(css).transitionAll).toBe(3);
  });
});
