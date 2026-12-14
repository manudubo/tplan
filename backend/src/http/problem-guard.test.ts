import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Every error answer goes through problem() (RFC 9457 phase 0, docs/api/README.md). The route tests check each error
 * they reach (test-utils/app.ts); this guard catches the ones no test reaches: an error body written by hand.
 *
 * Allowed by design: the health probes (`{ status, code }` for monitors) and the proxy's sign-up gate text 429.
 */
const SRC = join(__dirname, '..');
const ALLOWED = new Set(['routes/health.ts', 'routes/signup-gate.ts', 'http/problem.ts']);

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === 'test-utils' ? [] : sources(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('no error body is written by hand', () => {
  const files = sources(SRC).map((path) => ({ rel: relative(SRC, path).replace(/\\/g, '/'), text: readFileSync(path, 'utf8') }));

  it('finds the sources', () => {
    expect(files.length).toBeGreaterThan(50);
  });

  it('no `success: false` envelope outside http/problem.ts', () => {
    const offenders = files
      .filter((f) => !ALLOWED.has(f.rel))
      .flatMap((f) => (f.text.match(/success:\s*false(?:\s+as\s+const)?\s*[,}]/g) ?? []).map((m) => `${f.rel}: ${m}`));
    expect(offenders).toEqual([]);
  });

  it('no c.json / c.text with an error status', () => {
    const offenders = files
      .filter((f) => !ALLOWED.has(f.rel))
      .flatMap((f) => (f.text.match(/c\.(?:json|text)\((?:[^;]|\n)*?,\s*[45]\d\d\s*[,)]/g) ?? []).map((m) => `${f.rel}: ${m.slice(0, 120)}`));
    expect(offenders).toEqual([]);
  });
});
