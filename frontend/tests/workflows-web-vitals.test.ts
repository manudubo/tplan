// @vitest-environment node
// Lab Web Vitals in CI (roadmap 10 step 5, docs/practices/web-vitals-budgets.md): the workflow .github/workflows/web-vitals.yml
// follows the rules of the UX review and the repository agents. GitHub-hosted runners only (A1, OPS-01), pull requests only
// with WEB_VITALS_ENABLED and never for a fork, Dependabot or a draft, no permission by default and no write anywhere, no
// secret, actions pinned by full SHA to pins the other workflows already use, installs without lifecycle scripts, short
// artifact retention. It fails only through the budget script (the spec measures, the script judges), and it is not CI, so
// no deploy follows it. Each rule is a checker over the parsed YAML, and the checkers also run on broken copies, so a rule
// that stops catching its case fails here too.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import { parse } from 'yaml';

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  'continue-on-error'?: boolean;
  'working-directory'?: string;
}
interface Job {
  if?: string;
  'runs-on'?: unknown;
  'timeout-minutes'?: number;
  permissions?: unknown;
  steps: Step[];
}
interface Workflow {
  name: string;
  on: Record<string, unknown>;
  permissions?: unknown;
  jobs: Record<string, Job>;
}

const ROOT = resolve(__dirname, '../..');
const WF_DIR = join(ROOT, '.github/workflows');
const FILE = 'web-vitals.yml';
const raw = (f: string) => readFileSync(join(WF_DIR, f), 'utf8');
const load = (f: string) => parse(raw(f)) as Workflow;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const wf = load(FILE);

const SHA_REF = /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/;
const KNOWN_PINS = new Set(
  readdirSync(WF_DIR).filter((f) => f.endsWith('.yml') && f !== FILE)
    .flatMap((f) => Object.values(load(f).jobs).flatMap((j) => (j.steps ?? []).map((s) => s.uses).filter(Boolean) as string[])),
);
const norm = (s: string | undefined) => String(s ?? '').replace(/\s+/g, ' ').trim();
/** The alternatives of a job condition (split on top-level ||), each as its && clauses. */
function branches(cond: string | undefined): string[][] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  const s = norm(cond).replace(/^\$\{\{|\}\}$/g, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (depth === 0 && s.startsWith('||', i)) { out.push(cur); cur = ''; i++; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map((b) => b.trim().replace(/^\((.*)\)$/, '$1').split('&&').map((c) => c.trim()));
}

// --- the checkers -----------------------------------------------------------------------------------------------
const PR_GATE = [
  "github.event_name == 'pull_request'",
  "vars.WEB_VITALS_ENABLED != 'false'",
  'github.event.pull_request.head.repo.full_name == github.repository',
  "github.actor != 'dependabot[bot]'",
  '!github.event.pull_request.draft',
];
/** Jobs with a branch that can run on a pull request without the whole gate, or on any other automatic event. */
function looseGates(w: Workflow): string[] {
  return Object.entries(w.jobs).filter(([, j]) => branches(j.if).some((b) => {
    if (b.includes("github.event_name == 'workflow_dispatch'")) return !b.includes("github.actor != 'dependabot[bot]'");
    return !PR_GATE.every((c) => b.includes(c));
  })).map(([n]) => n);
}
function notGithubHosted(w: Workflow): string[] {
  return Object.entries(w.jobs).filter(([, j]) => typeof j['runs-on'] !== 'string' || !/^ubuntu-[\w.]+$/.test(j['runs-on'] as string)).map(([n]) => n);
}
function writers(w: Workflow): string[] {
  const all = [['(top)', w.permissions] as const, ...Object.entries(w.jobs).map(([n, j]) => [n, j.permissions] as const)];
  return all.filter(([, p]) => Object.values((p ?? {}) as Record<string, string>).some((v) => v !== 'read') || p === 'write-all').map(([n]) => n);
}
function unpinned(w: Workflow): string[] {
  return Object.values(w.jobs).flatMap((j) => j.steps.map((s) => s.uses).filter((u): u is string => !!u && (!SHA_REF.test(u) || !KNOWN_PINS.has(u))));
}
function scriptedInstalls(w: Workflow): string[] {
  return Object.values(w.jobs).flatMap((j) => j.steps.map((s) => s.run ?? ''))
    .flatMap((r) => r.split('\n')).filter((l) => /\bnpm (ci|i|install)\b/.test(l) && !l.includes('--ignore-scripts'));
}
function longRetention(w: Workflow): string[] {
  return Object.values(w.jobs).flatMap((j) => j.steps.filter((s) => s.uses?.startsWith('actions/upload-artifact@')))
    .filter((s) => !(Number(s.with?.['retention-days']) >= 1 && Number(s.with?.['retention-days']) <= 7)).map((s) => String(s.with?.['name']));
}
/** The budgets job judges only through summarize.mjs: the spec may not fail the job, the script must. */
function gateProblems(j: Job): string[] {
  const p: string[] = [];
  const spec = j.steps.findIndex((s) => (s.run ?? '').includes('e2e/web-vitals.spec.ts'));
  const judge = j.steps.findIndex((s) => (s.run ?? '').startsWith('node scripts/web-vitals/summarize.mjs '));
  const upload = j.steps.findIndex((s) => s.uses?.startsWith('actions/upload-artifact@'));
  if (spec < 0 || judge < 0 || upload < 0) return ['missing spec, summarize or upload step'];
  if (j.steps[spec]!['continue-on-error'] !== true) p.push('the spec step can fail the job');
  if (j.steps[judge]!['continue-on-error']) p.push('the budget step cannot fail the job');
  if (judge < spec) p.push('the budgets are judged before the measurement');
  if (upload < judge || j.steps[upload]!.if !== 'always()') p.push('the artifact is not uploaded after the judgement, always');
  return p;
}

describe('web-vitals.yml: GitHub-hosted, gated, least privilege', () => {
  it('has the budgets job and the manual expect-map job', () => {
    expect(Object.keys(wf.jobs).sort()).toEqual(['budgets', 'expect-map']);
  });

  it('runs every job on a GitHub-hosted runner, never self-hosted or switchable to it', () => {
    expect(notGithubHosted(wf)).toEqual([]);
    expect(JSON.stringify(wf)).not.toMatch(/self-hosted|vars\.RUNNER/);
    const broken = clone(wf);
    broken.jobs['budgets']!['runs-on'] = '${{ fromJSON(vars.RUNNER) }}';
    expect(notGithubHosted(broken)).toEqual(['budgets']);
  });

  it('runs on a pull request or by hand only, never pull_request_target, workflow_run, push or schedule', () => {
    expect(Object.keys(wf.on).sort()).toEqual(['pull_request', 'workflow_dispatch']);
    expect(raw(FILE)).not.toMatch(/pull_request_target|workflow_run|schedule:/);
    expect((wf.on['workflow_dispatch'] as { inputs: { modo: { options: string[] } } }).inputs.modo.options).toEqual(['presupuestos', 'expect-map']);
  });

  it('a pull request runs it only with WEB_VITALS_ENABLED, from this repository, not Dependabot, not a draft', () => {
    expect(looseGates(wf)).toEqual([]);
    expect(branches(wf.jobs['budgets']!.if).length).toBe(2);
    // The manual job never runs on a pull request.
    expect(branches(wf.jobs['expect-map']!.if)).toEqual([["github.event_name == 'workflow_dispatch'", "inputs.modo == 'expect-map'", "github.actor != 'dependabot[bot]'"]]);
    for (const drop of PR_GATE) {
      const broken = clone(wf);
      broken.jobs['budgets']!.if = broken.jobs['budgets']!.if!.replace(` && ${drop}`, '').replace(`${drop} && `, '');
      expect(looseGates(broken), drop).toEqual(['budgets']);
    }
  });

  it('grants nothing at the top level and only reads contents in each job; holds no secret', () => {
    expect(wf.permissions).toEqual({});
    for (const j of Object.values(wf.jobs)) expect(j.permissions).toEqual({ contents: 'read' });
    expect(writers(wf)).toEqual([]);
    const broken = clone(wf);
    broken.jobs['budgets']!.permissions = { contents: 'read', 'pull-requests': 'write' };
    expect(writers(broken)).toEqual(['budgets']);
    expect(raw(FILE)).not.toMatch(/secrets\.|GITHUB_TOKEN|GH_TOKEN/);
  });

  it('pins every action by full commit SHA, to a pin the other workflows already use', () => {
    expect(unpinned(wf)).toEqual([]);
    const broken = clone(wf);
    broken.jobs['budgets']!.steps[0]!.uses = 'actions/checkout@v4';
    expect(unpinned(broken)).toEqual(['actions/checkout@v4']);
  });

  it('every install skips lifecycle scripts; browsers with their deps only here, on GitHub-hosted runners', () => {
    expect(scriptedInstalls(wf)).toEqual([]);
    const broken = clone(wf);
    broken.jobs['budgets']!.steps.push({ run: 'npm i web-vitals' });
    expect(scriptedInstalls(broken)).toEqual(['npm i web-vitals']);
    // No package outside the lockfiles: nothing is installed by name.
    expect(raw(FILE)).not.toMatch(/npm (i|install) [^-]|npx (--yes|-y)/);
  });

  it('keeps every artifact 1 to 7 days, JSON only', () => {
    expect(longRetention(wf)).toEqual([]);
    const names = Object.values(wf.jobs).flatMap((j) => j.steps.filter((s) => s.uses?.startsWith('actions/upload-artifact@')).map((s) => s.with?.['name']));
    expect(names.sort()).toEqual(['web-vitals', 'web-vitals-expect-map']);
    expect(raw(FILE)).not.toMatch(/playwright-report|\.png/);
  });

  it('every job has a timeout, every checkout leaves no token on disk, no run line expands an expression', () => {
    for (const [n, j] of Object.entries(wf.jobs)) {
      expect(j['timeout-minutes'], n).toBeGreaterThan(0);
      expect(j['timeout-minutes'], n).toBeLessThanOrEqual(45);
      for (const s of j.steps.filter((x) => x.uses?.startsWith('actions/checkout@'))) expect(s.with?.['persist-credentials']).toBe(false);
      for (const s of j.steps) expect(s.run ?? '', `${n}: ${s.name}`).not.toContain('${{');
    }
  });

  it('is not CI: no deploy or release follows it, so it can never block one', () => {
    expect(wf.name).not.toBe('CI');
    for (const f of readdirSync(WF_DIR).filter((x) => x.endsWith('.yml'))) {
      const on = load(f).on as Record<string, { workflows?: string[] }> | undefined;
      expect(on?.['workflow_run']?.workflows ?? [], f).not.toContain(wf.name);
    }
  });
});

describe('web-vitals.yml: the budgets job measures with the spec and judges with the script', () => {
  const job = wf.jobs['budgets']!;

  it('fails only through summarize.mjs; the spec step reports; the artifact is uploaded either way', () => {
    expect(gateProblems(job)).toEqual([]);
    const lenient = clone(job);
    lenient.steps.find((s) => (s.run ?? '').startsWith('node scripts/web-vitals/summarize.mjs '))!['continue-on-error'] = true;
    expect(gateProblems(lenient)).toContain('the budget step cannot fail the job');
    const strictSpec = clone(job);
    delete strictSpec.steps.find((s) => (s.run ?? '').includes('e2e/web-vitals.spec.ts'))!['continue-on-error'];
    expect(gateProblems(strictSpec)).toContain('the spec step can fail the job');
  });

  it('builds with the mocked origins of the e2e jobs and the styleguide page, never a real backend or Keycloak', () => {
    const build = job.steps.find((s) => s.run === 'npm run build:frontend')!;
    expect(build.env?.['VITE_STYLEGUIDE']).toBe('1');
    expect(build.env?.['VITE_API_URL']).toBe('http://localhost:8787/api');
    expect(build.env?.['VITE_KEYCLOAK_URL']).toBe('http://localhost:8080');
    expect(build.env?.['VITE_VT_EXPECT_MAP']).toBeUndefined();
    expect(raw(FILE)).not.toMatch(/keycloak-flow\.sh|registration-stack\.sh|docker /);
  });

  it('runs only the web vitals spec, on chromium (CDP throttling), with the mocks, one worker, no retries', () => {
    const pw = job.steps.find((s) => (s.run ?? '').includes('npx playwright test'))!;
    expect(pw.run).toBe('npx playwright test --project=chromium e2e/web-vitals.spec.ts --retries=0 --workers=1');
    expect(pw.env?.['SKIP_REAL_AUTH']).toBe('true');
    expect(pw.env?.['WEB_VITALS_OUT']).toBe('${{ runner.temp }}/web-vitals');
  });
});

describe('web-vitals.yml: the expect-map job (pending item 16 of the audit)', () => {
  const steps = wf.jobs['expect-map']!.steps;
  const builds = steps.map((s, i) => [s, i] as const).filter(([s]) => s.run === 'npm run build:frontend');
  const runs = steps.map((s, i) => [s, i] as const).filter(([s]) => (s.run ?? '').includes('e2e/web-vitals.spec.ts'));

  it('builds twice, without and then with the flag, and measures after each build with its own label', () => {
    expect(builds.map(([s]) => s.env?.['VITE_VT_EXPECT_MAP'])).toEqual(['false', 'true']);
    expect(runs.map(([s]) => s.env?.['WEB_VITALS_LABEL'])).toEqual(['sin-expect', 'con-expect']);
    expect(builds[0]![1]).toBeLessThan(runs[0]![1]);
    expect(runs[0]![1]).toBeLessThan(builds[1]![1]);
    expect(builds[1]![1]).toBeLessThan(runs[1]![1]);
    // The same views and repetitions on both sides.
    expect(runs[0]![0].env?.['WEB_VITALS_VIEWS']).toBe(runs[1]![0].env?.['WEB_VITALS_VIEWS']);
    expect(runs[0]![0].env?.['WEB_VITALS_REPS']).toBe(runs[1]![0].env?.['WEB_VITALS_REPS']);
    expect(runs[0]![0].env?.['WEB_VITALS_VIEWS']).toMatch(/trip-city/);
    expect(runs[0]![0].env?.['WEB_VITALS_VIEWS']).toMatch(/profile/); // a control without #map
  });

  it('compares the two sides after both runs with compare-ab.mjs, which never fails on the result', () => {
    const cmp = steps.findIndex((s) => (s.run ?? '').startsWith('node scripts/web-vitals/compare-ab.mjs '));
    expect(cmp).toBeGreaterThan(runs[1]![1]);
    expect(steps[cmp]!.run).toContain('sin-expect" "$RUNNER_TEMP/expect-map/con-expect');
  });
});

describe('the scripts run in CI', () => {
  it('the test-scripts job of ci.yml runs the web vitals script tests', () => {
    const ci = load('ci.yml');
    expect(ci.jobs['test-scripts']!.steps.some((s) => s.run === 'node --test scripts/web-vitals/*.test.mjs')).toBe(true);
  });
});
