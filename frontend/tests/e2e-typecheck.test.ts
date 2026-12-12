// @vitest-environment node
// QA-10 (audit 2026-12-12): budget-es.spec called expectNoSideScroll(page, testInfo) with two arguments, and six calls in
// mobile-unified-errors.spec passed the step name where the helper takes testInfo. Playwright strips types without checking
// them, so the bug only showed once a page overflowed (testInfo.attach of a string). The E2E code is now typechecked in CI.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'fs';
import { join, resolve } from 'path';
import { parse } from 'yaml';

const ROOT = resolve(__dirname, '../..');
const E2E = join(ROOT, 'tests/e2e');

function specFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? specFiles(join(dir, d.name)) : d.name.endsWith('.ts') ? [join(dir, d.name)] : []);
}

/** The top-level arguments of each call of `name(` in `src` (enough for the helper's simple call sites). */
function callArgs(src: string, name: string): string[][] {
  const out: string[][] = [];
  let at = src.indexOf(`${name}(`);
  while (at !== -1) {
    const before = src.slice(Math.max(0, at - 16), at);
    let i = at + name.length + 1;
    let depth = 0;
    let arg = '';
    const args: string[] = [];
    for (; i < src.length; i++) {
      const c = src[i]!;
      if (c === "'" || c === '"' || c === '`') {
        // A string literal: copy it whole, so a comma inside a step name is not an argument separator.
        const end = src.indexOf(c, i + 1);
        arg += src.slice(i, end + 1);
        i = end;
        continue;
      }
      if ('([{'.includes(c)) depth++;
      if (')]}'.includes(c)) {
        if (depth === 0) break;
        depth--;
      }
      if (c === ',' && depth === 0) { args.push(arg.trim()); arg = ''; continue; }
      arg += c;
    }
    if (arg.trim()) args.push(arg.trim());
    if (!/function\s+$/.test(before)) out.push(args);
    at = src.indexOf(`${name}(`, i);
  }
  return out;
}

describe('E2E helpers are called with their full signature (QA-10)', () => {
  it('every expectNoSideScroll call passes page, testInfo and a step name', () => {
    const calls = specFiles(E2E).flatMap((f) => callArgs(readFileSync(f, 'utf8'), 'expectNoSideScroll').map((a) => ({ f, a })));
    expect(calls.length).toBeGreaterThan(20);
    const wrong = calls.filter(({ a }) => a.length !== 3 || !/testInfo|test\.info\(\)/.test(a[1]!)).map(({ f, a }) => `${f.slice(ROOT.length + 1)}: (${a.join(', ')})`);
    expect(wrong).toEqual([]);
  });
});

describe('the E2E code is typechecked in CI (QA-10)', () => {
  it('tests/tsconfig.json is strict and covers the specs and fixtures', () => {
    const path = join(ROOT, 'tests/tsconfig.json');
    expect(existsSync(path)).toBe(true);
    const cfg = JSON.parse(readFileSync(path, 'utf8')) as { compilerOptions: Record<string, unknown>; include: string[] };
    expect(cfg.compilerOptions['strict']).toBe(true);
    expect(cfg.compilerOptions['noEmit']).toBe(true);
    expect(cfg.include).toContain('**/*.ts');
  });

  it('the e2e job runs tsc on tests/ after both installs and before any spec runs', () => {
    const wf = parse(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')) as { jobs: Record<string, { steps: Array<{ run?: string; name?: string }> }> };
    const steps = wf.jobs['e2e']!.steps;
    const tsc = steps.findIndex((s) => /(^|\s|\/)tsc -p tests(\s|$)/.test(s.run ?? ''));
    expect(tsc).toBeGreaterThan(-1);
    const installs = steps.map((s, i) => (/^npm ci\b/.test(s.run ?? '') ? i : -1)).filter((i) => i >= 0);
    expect(installs.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...installs)).toBeLessThan(tsc);
    const firstSpec = steps.findIndex((s) => /playwright test/.test(s.run ?? ''));
    expect(tsc).toBeLessThan(firstSpec);
  });
});
