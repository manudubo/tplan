// @vitest-environment node
// The production-flags run of CI (ci.yml, job e2e-prodflags) builds and tests with the switches a fresh self-hosted
// deployment gets. Its list comes from scripts/ci/prod-flags.mjs, which reads the compose files. These tests fail when
// the lists drift apart: a switch added to the compose files but not to the Dockerfile, a switch read by the frontend
// that production never sets, or a CI job that types its own list instead of reading the compose files.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain .mjs script, no types
import { DEPLOYMENT_SETTINGS, SPEC_MARKERS, prodFlags, specMarkers } from '../../scripts/ci/prod-flags.mjs';

const ROOT = resolve(__dirname, '../..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');
const flags = prodFlags(ROOT) as { frontend: Record<string, string>; backend: Record<string, string> };

/** Frontend switches the source reads but production does not set on purpose: their code default is what ships. */
const CODE_DEFAULT: Record<string, string> = {
  VITE_FEATURE_OPTIMISTIC_CREATE: 'on unless set to false (optimisticCreateFlag.ts); production does not set it, so it ships on, as in CI',
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? sourceFiles(full) : /\.(ts|mts)$/.test(name) ? [full] : [];
  });
}

describe('production flags (scripts/ci/prod-flags.mjs)', () => {
  it('finds the switches of both compose files (not an empty or broken read)', () => {
    expect(Object.keys(flags.frontend).length).toBeGreaterThanOrEqual(15);
    expect(flags.frontend['VITE_FEATURE_MOTION_V2']).toBe('true');
    expect(flags.backend['API_STATUS_V2']).toBe('true');
    expect(flags.backend['DPOP_MODE']).toBe('log');
  });

  it('every frontend switch of the compose file is a build argument of the frontend image, and the other way round', () => {
    const dockerArgs = [...read('deploy/selfhost/frontend/Dockerfile').matchAll(/^ARG (VITE_[A-Z0-9_]+)=/gm)].map((m) => m[1]!);
    for (const k of Object.keys(flags.frontend)) expect(dockerArgs, `${k} is set in the compose file but not passed by the Dockerfile`).toContain(k);
    const settings = new Set(['VITE_BASE', 'VITE_API_URL', 'VITE_KEYCLOAK_URL', 'VITE_KEYCLOAK_REALM', 'VITE_KEYCLOAK_CLIENT_ID', 'VITE_TILE_PROVIDER', 'VITE_TILE_URL', ...Object.keys(DEPLOYMENT_SETTINGS)]);
    for (const k of dockerArgs) {
      if (!settings.has(k)) expect(Object.keys(flags.frontend), `${k} is a Dockerfile argument with no default in docker-compose.frontend.yml`).toContain(k);
    }
  });

  it('every switch the frontend reads is set by production or listed with its code default', () => {
    const read = new Set<string>();
    for (const f of [...sourceFiles(join(ROOT, 'frontend/src')), ...sourceFiles(join(ROOT, 'frontend/build'))]) {
      for (const m of readFileSync(f, 'utf8').matchAll(/\b(VITE_(?:FEATURE_[A-Z0-9_]+|PASSKEY_SIGNAL|STEPUP_ACR|WEB_VITALS_BEACON))\b/g)) read.add(m[1]!);
    }
    for (const k of read) {
      expect(k in flags.frontend || k in CODE_DEFAULT, `${k} is read by the frontend but production never sets it`).toBe(true);
    }
    for (const k of Object.keys(flags.frontend)) expect(read, `${k} is set by production but no frontend code reads it`).toContain(k);
  });

  it('the CI run reads the list from the script, and types none of its own', () => {
    const ci = read('.github/workflows/ci.yml');
    const start = ci.indexOf('\n  e2e-prodflags:\n');
    expect(start, 'ci.yml has no e2e-prodflags job').toBeGreaterThan(-1);
    const next = ci.slice(start + 1).search(/\n {2}[a-z0-9-]+:\n/);
    const job = ci.slice(start, next < 0 ? undefined : start + 1 + next);
    expect(job).toContain('node scripts/ci/prod-flags.mjs frontend >> "$GITHUB_ENV"');
    expect(job).toContain('node scripts/ci/prod-flags.mjs backend >> "$GITHUB_ENV"');
    expect(job).toContain('node scripts/ci/prod-flags.mjs specs >> "$GITHUB_ENV"');
    expect(job, 'the job sets an E2E marker by hand').not.toMatch(/^\s+[A-Z_]+_(BUILD|OFF):/m);
    expect(job, 'the job sets a switch by hand').not.toMatch(/^\s+VITE_(FEATURE_[A-Z0-9_]+|PASSKEY_SIGNAL|STEPUP_ACR|WEB_VITALS_BEACON):/m);
    expect(job).toContain('BUNDLE_BUDGET_FILE: build/bundle-budget.prod-flags.json');
  });

  it('every E2E marker of a switch (X_BUILD, X_FEATURE_OFF) follows the production value of that switch', () => {
    const e2e = join(ROOT, 'tests/e2e');
    const read = readdirSync(e2e).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join(e2e, f), 'utf8')).join('\n');
    const markers = new Set([...read.matchAll(/process\.env(?:\.|\[')([A-Z_]+_(?:BUILD|FEATURE_OFF|VISIBLE_OFF))/g)].map((m) => m[1]));
    const mapped = new Set(Object.values(SPEC_MARKERS as Record<string, { on?: string; off?: string }>).flatMap((m) => [m.on, m.off]).concat('MAP_CANVAS_BUILD'));
    expect(markers.size).toBeGreaterThan(3);
    for (const m of markers) expect(mapped.has(m), `${m} is read by a spec but scripts/ci/prod-flags.mjs does not map it`).toBe(true);
    const out = specMarkers(flags.frontend) as Record<string, string>;
    for (const [flag, m] of Object.entries(SPEC_MARKERS as Record<string, { on?: string; off?: string }>)) {
      if (m.on) expect(out[m.on] === '1', `${m.on} for ${flag}=${flags.frontend[flag]}`).toBe(flags.frontend[flag] === 'true');
      if (m.off) expect(out[m.off] === '1', `${m.off} for ${flag}=${flags.frontend[flag]}`).toBe(flags.frontend[flag] === 'false');
    }
  });
});
