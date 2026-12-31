// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkBudget, measureDist, summarize, upFrontAssets, type BundleBudget } from '../build/bundleBudget';

/**
 * PERF-01. Part one tests the measuring logic on a tiny fake dist. Part two measures the real
 * `frontend/dist` against `build/bundle-budget.json`: it runs when a build exists, and CI sets
 * BUNDLE_BUDGET_REQUIRE=1 so a missing build fails instead of skipping.
 */

const DIST = path.resolve(__dirname, '../dist');
const REQUIRE = process.env['BUNDLE_BUDGET_REQUIRE'] === '1';
// The default budget is for the build CI tests with (switches off). BUNDLE_BUDGET_FILE points at another one, relative to
// frontend/: the production-flags run (ci.yml e2e-prodflags) checks its build against build/bundle-budget.prod-flags.json.
const BUDGET_FILE = process.env['BUNDLE_BUDGET_FILE'] ?? 'build/bundle-budget.json';
const budget = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', BUDGET_FILE), 'utf8')) as BundleBudget;

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function fakeDist(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dist-'));
  tmp.push(dir);
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'assets/a-1.js'), 'x'.repeat(5000));
  fs.writeFileSync(path.join(dir, 'assets/lazy-2.js'), 'y'.repeat(9000));
  fs.writeFileSync(path.join(dir, 'assets/a-3.css'), 'z'.repeat(3000));
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    '<script type="module" crossorigin src="/assets/a-1.js"></script><link rel="stylesheet" href="/assets/a-3.css"><link rel="icon" href="/assets/icon.svg">',
  );
  return dir;
}

describe('bundle budget logic', () => {
  it('reads only what the page loads up front', () => {
    const html = '<script type="module" src="./assets/m-1.js"></script><link rel="modulepreload" href="./assets/p-2.js"><link rel="stylesheet" href="./assets/s-3.css"><link rel="prefetch" href="./assets/lazy-4.js"><link rel="icon" href="./assets/i.svg">';
    expect(upFrontAssets(html).sort()).toEqual(['assets/m-1.js', 'assets/p-2.js', 'assets/s-3.css']);
  });

  it('counts a lazy chunk in the totals but not in the page', () => {
    const m = measureDist(fakeDist());
    expect(m.totalJs).toBeGreaterThan(m.pages['index.html']!.js);
    expect(m.pages['index.html']!.js).toBeGreaterThan(0);
    expect(m.pages['index.html']!.css).toBeGreaterThan(0);
    expect(m.largestJs.file).toBe('assets/lazy-2.js');
  });

  it('reports every limit that is exceeded, and nothing when within budget', () => {
    const m = measureDist(fakeDist());
    const roomy: BundleBudget = { note: '', totalJs: 1e6, totalCss: 1e6, largestJs: 1e6, pageJs: 1e6, pageCss: 1e6 };
    expect(checkBudget(m, roomy)).toEqual([]);
    const tight: BundleBudget = { ...roomy, totalJs: 1, pageOverrides: { 'index.html': { css: 1 } } };
    const over = checkBudget(m, tight);
    expect(over).toHaveLength(2);
    expect(over.join('\n')).toMatch(/total JS/);
    expect(over.join('\n')).toMatch(/index\.html up-front CSS/);
  });

  it('has a baseline note and ceilings that are positive numbers', () => {
    expect(budget.note.length).toBeGreaterThan(20);
    for (const k of ['totalJs', 'totalCss', 'largestJs', 'pageJs', 'pageCss'] as const) expect(budget[k]).toBeGreaterThan(0);
  });
});

describe('built dist is within the bundle budget', () => {
  const built = fs.existsSync(path.join(DIST, 'assets'));
  if (REQUIRE) it('has a dist to measure (BUNDLE_BUDGET_REQUIRE=1)', () => expect(built).toBe(true));
  it.skipIf(!built)('stays at or under every ceiling', () => {
    const m = measureDist(DIST);
    const table = summarize(m, budget);
    if (process.env['GITHUB_STEP_SUMMARY']) fs.appendFileSync(process.env['GITHUB_STEP_SUMMARY'], `### Bundle budget (${BUDGET_FILE})\n\n${table}\n`);
    expect(checkBudget(m, budget), table).toEqual([]);
  });
});
