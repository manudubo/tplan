// @vitest-environment node
// REF-09 (audit 2026-12-12): <link rel="expect" href="#map" blocking="render"> on the pages with a map, behind the
// build flag VITE_VT_EXPECT_MAP, off by default (render blocking must be measured before it ships).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ResolvedConfig } from 'vite';
import { EXPECT_MAP_TAG, injectExpectMap, isExpectMapEnabled, viewTransitionExpectPlugin } from '../build/viewTransitionExpect';

const ROOT = resolve(__dirname, '..');
const page = (name: string) => readFileSync(resolve(ROOT, name), 'utf8');

function run(flag: string | undefined, html: string): string {
  const p = viewTransitionExpectPlugin();
  (p.configResolved as (c: ResolvedConfig) => void)({ env: flag === undefined ? {} : { VITE_VT_EXPECT_MAP: flag } } as unknown as ResolvedConfig);
  return (p.transformIndexHtml as (h: string) => string)(html);
}

describe('rel=expect for the map snapshot (REF-09)', () => {
  it('is off unless the flag says true, 1, on or yes', () => {
    expect([undefined, '', 'false', '0', 'off', 'maybe'].map(isExpectMapEnabled)).toEqual([false, false, false, false, false, false]);
    expect(['true', '1', 'on', 'YES '].map(isExpectMapEnabled)).toEqual([true, true, true, true]);
  });

  it('off (the default), the build leaves every page as it was', () => {
    const trip = page('trip.html');
    expect(run(undefined, trip)).toBe(trip);
    expect(run('false', trip)).toBe(trip);
  });

  it('on, a page with #map gets one tag at the end of <head>, and only once', () => {
    const out = run('true', page('trip.html'));
    const head = out.slice(0, out.search(/<\/head>/i));
    expect(head.split(EXPECT_MAP_TAG).length - 1).toBe(1);
    expect(injectExpectMap(out)).toBe(out);
    expect(run('1', page('kyoto.html'))).toContain(EXPECT_MAP_TAG);
  });

  it('on, a page without a map is untouched (blocking on a missing id would hold the render until the whole parse)', () => {
    const dash = page('dashboard.html');
    expect(dash).not.toMatch(/id="map"/);
    expect(run('true', dash)).toBe(dash);
  });

  it('adds no script, so the CSP hashes do not change', () => {
    expect(EXPECT_MAP_TAG).not.toMatch(/<script/i);
    expect(EXPECT_MAP_TAG).toMatch(/^<link rel="expect" href="#map" blocking="render">$/);
  });

  it('is registered in the Vite config', () => {
    expect(readFileSync(resolve(ROOT, 'vite.config.ts'), 'utf8')).toMatch(/viewTransitionExpectPlugin\(\)/);
  });
});
