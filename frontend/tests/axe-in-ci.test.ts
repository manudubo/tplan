// @vitest-environment node
// Audit 2026-12-12 QA-03: axe has to run in CI. Seven specs carried axe tests that were `fixme` without axe-core, and
// no workflow step that ran them installed it, so the accessibility checks of the main pages were a green skip.
// Parses the real workflows: every spec that loads axe (tests/e2e/fixtures/axe.ts, or its own loader reading
// AXE_CORE_PATH) is named in a step that runs it with AXE_CORE_PATH set, after the job installed axe-core at exactly
// the pinned version; the specs on the shared loader also get CI_AXE=1, so a missing axe-core fails instead of
// skipping. Every axe-core install in the workflows is that same version.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { resolve, join } from 'path';
import { parse } from 'yaml';

interface Step { name?: string; run?: string; env?: Record<string, string>; 'working-directory'?: string }
interface Job { steps?: Step[] }
interface Workflow { jobs: Record<string, Job> }

const ROOT = resolve(__dirname, '../..');
const E2E = join(ROOT, 'tests/e2e');
const WORKFLOWS = join(ROOT, '.github/workflows');
const PINNED = '4.12.1';

const loaderSource = readFileSync(join(E2E, 'fixtures/axe.ts'), 'utf8');
const specs = readdirSync(E2E).filter((f) => f.endsWith('.spec.ts'));
const src = (f: string) => readFileSync(join(E2E, f), 'utf8');
/** Specs on the shared loader. */
const sharedLoader = specs.filter((f) => /from '\.\/fixtures\/axe'/.test(src(f)));
/** Every spec that runs axe at all (shared loader or its own AXE_CORE_PATH loader). */
const axeSpecs = specs.filter((f) => sharedLoader.includes(f) || /AXE_CORE_PATH/.test(src(f)));

const workflows = readdirSync(WORKFLOWS)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({ file: f, raw: readFileSync(join(WORKFLOWS, f), 'utf8'), wf: parse(readFileSync(join(WORKFLOWS, f), 'utf8')) as Workflow }));

/** Steps that run Playwright with axe-core available, after the job installed axe-core at the pinned version. */
const axeSteps = workflows.flatMap(({ file, wf }) =>
  Object.entries(wf.jobs ?? {}).flatMap(([job, j]) => {
    const steps = j.steps ?? [];
    const install = steps.findIndex((s) => new RegExp(`npm i[^\\n]*--ignore-scripts[^\\n]*axe-core@${PINNED.replace(/\./g, '\\.')}\\b`).test(s.run ?? ''));
    if (install < 0) return [];
    return steps
      .slice(install + 1)
      .filter((s) => /playwright test/.test(s.run ?? '') && /axe-core\/axe\.min\.js$/.test(s.env?.['AXE_CORE_PATH'] ?? ''))
      .map((s) => ({ where: `${file} ${job}: ${s.name ?? s.run}`, run: s.run!, ciAxe: s.env?.['CI_AXE'] === '1' }));
  }),
);
const named = (spec: string, run: string) => new RegExp(`(^|[\\s/])${spec.replace(/\.spec\.ts$/, '').replace(/[-.]/g, '\\$&')}(\\.spec\\.ts)?(\\s|$)`).test(run);

describe('axe runs in CI (QA-03)', () => {
  it('finds the specs and the steps (the test itself is not vacuous)', () => {
    expect(sharedLoader.length).toBeGreaterThanOrEqual(7);
    expect(axeSpecs.length).toBeGreaterThan(sharedLoader.length);
    expect(axeSteps.length).toBeGreaterThan(0);
  });

  it.each(axeSpecs)('%s runs in a CI step with axe-core installed and AXE_CORE_PATH set', (spec) => {
    const where = axeSteps.filter((s) => named(spec, s.run)).map((s) => s.where);
    expect(where, `${spec} loads axe but no workflow step runs it with axe-core@${PINNED} installed and AXE_CORE_PATH set`).not.toEqual([]);
  });

  it.each(sharedLoader)('%s runs with CI_AXE=1, so a missing axe-core fails the job', (spec) => {
    const strict = axeSteps.filter((s) => named(spec, s.run) && s.ciAxe);
    expect(strict.map((s) => s.where), `${spec}: no step runs it with CI_AXE: '1'`).not.toEqual([]);
  });

  it('a step that greps its specs keeps their axe tests (titles contain "axe")', () => {
    for (const s of axeSteps.filter((x) => /--grep axe\b/.test(x.run))) {
      for (const spec of sharedLoader.filter((f) => named(f, s.run))) {
        // Each axe test sits in a describe or test whose title says axe.
        expect(src(spec), `${spec} is run with --grep axe but no title mentions axe`).toMatch(/(describe|test)\([^\n]*axe/i);
      }
    }
  });

  it(`every axe-core install in the workflows is exactly ${PINNED}, with lifecycle scripts off`, () => {
    const installs = workflows.flatMap(({ file, raw }) => [...raw.matchAll(/^.*\baxe-core(@\S*)?(?=\s|$).*$/gm)].filter((m) => /npm (i|install|ci)\b/.test(m[0])).map((m) => ({ file, line: m[0].trim() })));
    expect(installs.length).toBeGreaterThan(0);
    for (const i of installs) {
      expect(i.line, i.file).toContain(`axe-core@${PINNED}`);
      expect(i.line, i.file).toContain('--ignore-scripts');
    }
  });

  it('the shared loader names the same version and fails under CI_AXE=1', () => {
    expect(loaderSource).toContain(`AXE_VERSION = '${PINNED}'`);
    expect(loaderSource).toMatch(/CI_AXE'\] === '1'/);
    expect(loaderSource).toMatch(/if \(REQUIRE_AXE\) \{\s*throw/);
  });

  it('the axe step for the Keycloak theme checks the theme the realm uses now', () => {
    const active = /active_login_theme\s*=\s*"([^"]+)"/.exec(readFileSync(join(ROOT, 'terraform/keycloak/main.tf'), 'utf8'))?.[1];
    expect(active).toBeTruthy();
    const security = readFileSync(join(WORKFLOWS, 'security.yml'), 'utf8');
    const themes = [...security.matchAll(/IDP_THEME:\s*(\S+)/g)].map((m) => m[1]);
    expect(themes.length).toBeGreaterThan(0);
    expect(new Set(themes)).toEqual(new Set([active]));
  });
});
