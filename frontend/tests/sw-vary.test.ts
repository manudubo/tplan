// @vitest-environment node
// The precache stores assets with cache.add(url) (no Origin header) while module scripts are
// requested with one. A host answering `Vary: Origin` (vite preview, many CDNs) would turn
// every module into a cache miss: offline pages lose their JS (qa-sw.spec.ts "offline: a city
// never opened before", ~25% flaky under load before the fix).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const SRC = readFileSync(resolve(__dirname, '../public/sw.js'), 'utf8');

describe('service worker cache-first branch', () => {
  it('matches precached assets regardless of Vary', () => {
    expect(SRC).toMatch(/caches\.match\(request,\s*\{\s*ignoreVary:\s*true\s*\}\)/);
  });

  it('does not match the bare request anywhere else for assets', () => {
    expect(SRC).not.toMatch(/caches\.match\(request\)/);
  });
});
