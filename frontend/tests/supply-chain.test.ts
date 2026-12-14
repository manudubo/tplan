// @vitest-environment node
// Supply-chain guards (audit "dependencies"): packages the backend bundle
// imports at runtime must be dependencies, or `npm audit --omit=dev` and
// `npm ci --omit=dev` under-report what actually ships.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, resolve } from 'path';

const ROOT = resolve(__dirname, '../..');
const backend = JSON.parse(readFileSync(join(ROOT, 'backend/package.json'), 'utf8')) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

/** Source files that end up in the production bundles, excluding dev-only entry points and test helpers. */
const DEV_ONLY = new Set(['dev.ts', 'seed.ts']);
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === 'test-utils' ? [] : sources(p);
    return /\.ts$/.test(n) && !DEV_ONLY.has(n) && !/\.test\.ts$/.test(n) ? [p] : [];
  });
}

describe('backend runtime packages are declared as dependencies', () => {
  const imported = new Set<string>();
  for (const f of sources(join(ROOT, 'backend/src'))) {
    const text = readFileSync(f, 'utf8');
    for (const m of text.matchAll(/^(?:import|export)\s[^'"]*?from\s+'([^'./][^']*)'/gm)) {
      if (/^import\s+type\b/.test(m[0])) continue;
      const spec = m[1]!;
      if (spec.startsWith('node:')) continue;
      imported.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]!);
    }
  }

  it('finds the runtime imports', () => {
    expect([...imported]).toEqual(expect.arrayContaining(['hono', 'pg', '@hono/node-server']));
  });

  it.each([...imported].sort())('%s is not only a devDependency', (pkg) => {
    expect(backend.dependencies[pkg] ?? null, pkg).not.toBeNull();
    expect(backend.devDependencies[pkg]).toBeUndefined();
  });
});

describe('advisory floors in the lockfile (npm audit --omit=dev was clean when set)', () => {
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, { version: string }>;
  };
  const atLeast = (v: string, min: string) => {
    const a = v.split('.').map(Number);
    const b = min.split('.').map(Number);
    for (let i = 0; i < 3; i++) if (a[i]! !== b[i]!) return a[i]! > b[i]!;
    return true;
  };

  // DOMPurify IN_PLACE advisories (GHSA-55q2-fjhq-7xh7, GHSA-6688-9rhm-gjv2): fixed after 3.4.15.
  // Hono advisories incl. GHSA-8j4g-w8fx-2239 (CORS ReDoS): fixed after 4.13.6.
  // @hono/node-server GHSA-frvp-7c67-39w9: fixed in 1.19.15.
  it.each([
    ['dompurify', '3.4.16'],
    ['hono', '4.13.7'],
    ['@hono/node-server', '1.19.15'],
  ])('%s resolves to >= %s', (name, min) => {
    const v = lock.packages[`node_modules/${name}`]?.version;
    expect(v, name).toBeDefined();
    expect(atLeast(v!, min), `${name}@${v}`).toBe(true);
  });
});
