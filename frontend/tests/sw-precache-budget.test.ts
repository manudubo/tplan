// @vitest-environment node
// P3: the install-time precache is the startup level only (target <= 200 KB gzip, was 605 KB / 78 files).
// The real-build check runs when a build directory is given (SW_BUDGET_DIST=<dist> npx vitest run ...); the
// synthetic checks always run.
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { gzipSync } from 'zlib';
import { resolve } from 'path';
import { htmlAssetRefs } from '../build/swVersionPlugin';

const BUDGET_BYTES = 200 * 1024;

describe('htmlAssetRefs', () => {
  it('collects module scripts, modulepreload and stylesheet links under assets/, with or without a base', () => {
    const html = `
      <script>window.x = "assets/not-a-ref.js"</script>
      <script type="module" crossorigin src="/tplan/assets/a-1.js"></script>
      <link rel="modulepreload" crossorigin href="assets/b-2.js">
      <link rel="stylesheet" crossorigin href="/assets/c-3.css?v=1">
      <link rel="icon" href="/tplan/icons/icon-192.png">
      <link rel="preload" as="font" href="/tplan/assets/inter-latin-400-x.woff2">
      <link rel="manifest" href="manifest.json">`;
    expect(htmlAssetRefs(html)).toEqual(['./assets/a-1.js', './assets/b-2.js', './assets/c-3.css']);
  });
});

const dist = process.env.SW_BUDGET_DIST;

function load(): { sw: string; stamped: string[]; listed: string[] } {
  const sw = readFileSync(resolve(dist ?? '.', 'sw.js'), 'utf8');
  const stamped = JSON.parse(/const BUILD_ASSETS = (\[.*?\]);/s.exec(sw)![1]!) as string[];
  const pages = [...sw.matchAll(/'(\.\/[a-z0-9-]+\.html)'/g)].map((m) => m[1]!);
  return { sw, stamped, listed: [...new Set([...pages, ...stamped])] };
}

describe.runIf(dist && existsSync(resolve(dist, 'sw.js')))('precache of a real build', () => {
  it('stays within the byte budget (gzip)', () => {
    const { listed } = load();
    const bytes = listed.reduce((sum, u) => sum + gzipSync(readFileSync(resolve(dist ?? '.', u))).length, 0);
    expect(bytes).toBeLessThanOrEqual(BUDGET_BYTES);
  });

  it('has no latin-ext font, no lazy planner/budget/share chunk and no map tile', () => {
    const { sw, stamped } = load();
    expect(stamped.some((u) => /latin-ext/.test(u))).toBe(false);
    expect(stamped.some((u) => /aiPlanner|budgetView|shareView/.test(u))).toBe(false);
    expect(sw).not.toMatch(/tile\.openstreetmap\.org\/\d/);
  });

  it('every listed file exists in the build', () => {
    for (const u of load().listed) expect(existsSync(resolve(dist ?? '.', u))).toBe(true);
  });
});
