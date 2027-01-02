// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// BE-08 phase C (docs/api/fase-c-inventario.md): the files that hold the old-and-new status compatibility of
// API_STATUS_V2 are listed in that document, each with what phase C does to it. This test keeps the list and the code
// equal, so phase C is a mechanical commit and nothing new joins the old half unnoticed. It removes nothing.

const ROOT = resolve(__dirname, '../../..');
const DOC = 'docs/api/fase-c-inventario.md';
const SCAN = ['backend/src', 'frontend/src', 'frontend/tests', 'contracts', 'tests/e2e', 'tools/mcp-tplan', 'deploy/selfhost'];
const EXTENSIONS = /\.(ts|mjs|json|yml|example)$/;
const MARKER = /apiStatusV2|API_STATUS_V2|statusCompat|isStaleTrip|isOrderingMismatch|statusesV2|statusV2|"v2"/;
/** Matches of the marker that are not about API_STATUS_V2, with the reason. */
const NOT_COMPAT: Record<string, string> = {
  'backend/src/http/status-v2-inventory.test.ts': 'this test',
  'frontend/tests/account-roles-v2.test.ts': '"v2" is the Keycloak account-roles switch, not the API statuses',
  'tests/e2e/idp-config.spec.ts': '"v2" is the master realm browser-flow pointer (MASTER-MFA-01), not the API statuses',
  'frontend/tests/prod-flags.test.ts': 'checks that the production switch list reads API_STATUS_V2 from the compose file; holds no compatibility code',
};

function walk(dir: string): string[] {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return []; }
  return entries.flatMap((name) => {
    if (name === 'node_modules' || name === 'dist' || name === 'test-results') return [];
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : EXTENSIONS.test(name) || name.endsWith('.env.example') ? [full] : [];
  });
}

function filesWithCompat(): string[] {
  return SCAN.flatMap((d) => walk(join(ROOT, d)))
    .map((f) => relative(ROOT, f).split('\\').join('/'))
    .filter((f) => !(f in NOT_COMPAT) && MARKER.test(readFileSync(join(ROOT, f), 'utf8')))
    .sort();
}

function listedInDoc(): string[] {
  const doc = readFileSync(join(ROOT, DOC), 'utf8');
  const start = doc.indexOf('<!-- inventario:inicio -->');
  const end = doc.indexOf('<!-- inventario:fin -->');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return [...doc.slice(start, end).matchAll(/^\| `([^`]+)` \| ([^|]+) \|$/gm)].map((m) => m[1]!).sort();
}

describe('BE-08 phase C inventory (docs/api/fase-c-inventario.md)', () => {
  it('lists exactly the files that hold API_STATUS_V2 compatibility', () => {
    expect(listedInDoc()).toEqual(filesWithCompat());
  });

  it('gives each file an action', () => {
    const doc = readFileSync(join(ROOT, DOC), 'utf8');
    for (const m of doc.matchAll(/^\| `([^`]+)` \| ([^|]*) \|$/gm)) expect(m[2]!.trim(), m[1]).not.toBe('');
  });

  it('the scan sees the flag itself and the frontend half (it is not vacuous)', () => {
    const found = filesWithCompat();
    expect(found).toContain('backend/src/http/status-v2.ts');
    expect(found).toContain('frontend/src/api/statusCompat.ts');
    expect(found).toContain('contracts/api-preconditions.json');
  });

  it('every exception still exists (a stale exception hides nothing new)', () => {
    for (const f of Object.keys(NOT_COMPAT)) expect(() => statSync(join(ROOT, f)), f).not.toThrow();
  });
});
