// @vitest-environment node
// Audit 2026-12-12 (A1, OPS-01, OPS-03, OPS-04): the self-hosted runners share the production host, so a pull
// request, a Dependabot bump or a feature branch must never land there, and no install may run lifecycle scripts
// on a runner that can be self-hosted. This file EVALUATES each job's `runs-on` expression (a small evaluator for
// the subset of the GitHub expression language the workflows use) against the events that matter, with the
// runner variables set to a self-hosted label, instead of comparing strings: a rewording that keeps the meaning
// passes, one that lets a pull request onto the host fails.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import { parse } from 'yaml';

const WF_DIR = resolve(__dirname, '../../.github/workflows');
const ALL = readdirSync(WF_DIR).filter((f) => f.endsWith('.yml'));

interface Step {
  name?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
}
interface Job {
  'runs-on'?: string;
  steps?: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  jobs: Record<string, Job>;
}
const load = (f: string) => parse(readFileSync(join(WF_DIR, f), 'utf8')) as Workflow;

// --- a tiny evaluator for GitHub Actions expressions --------------------------------------------------------------
type Val = string | number | boolean | null | Val[] | { [k: string]: Val };
type Ctx = Record<string, Val>;

function tokenize(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'") {
      let j = i + 1;
      let s = '';
      for (;;) {
        if (j >= src.length) throw new Error(`unterminated string in ${src}`);
        if (src[j] === "'" && src[j + 1] === "'") { s += "'"; j += 2; continue; }
        if (src[j] === "'") break;
        s += src[j];
        j++;
      }
      out.push(`'${s}`);
      i = j + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['==', '!=', '&&', '||'].includes(two)) { out.push(two); i += 2; continue; }
    if ('()!,'.includes(c)) { out.push(c); i++; continue; }
    const m = /^[A-Za-z_][\w.-]*/.exec(src.slice(i));
    if (!m) throw new Error(`unexpected '${c}' in ${src}`);
    out.push(m[0]);
    i += m[0].length;
  }
  return out;
}

const truthy = (v: Val): boolean => !(v === false || v === null || v === '' || v === 0 || (typeof v === 'number' && Number.isNaN(v)));
const eq = (a: Val, b: Val): boolean =>
  typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b;

function evaluate(expr: string, ctx: Ctx): Val {
  const t = tokenize(expr);
  let p = 0;
  const peek = () => t[p];
  const take = (want?: string) => {
    const tok = t[p++];
    if (want !== undefined && tok !== want) throw new Error(`expected ${want}, got ${tok} in ${expr}`);
    return tok!;
  };
  const lookup = (path: string): Val => {
    let cur: Val | undefined = ctx;
    for (const part of path.split('.')) {
      cur = cur && typeof cur === 'object' && !Array.isArray(cur) ? (cur as Record<string, Val>)[part] : undefined;
    }
    return cur === undefined ? null : cur;
  };
  const primary = (): Val => {
    const tok = take();
    if (tok === '(') { const v = or(); take(')'); return v; }
    if (tok === '!') return !truthy(primary());
    if (tok.startsWith("'")) return tok.slice(1);
    if (tok === 'true') return true;
    if (tok === 'false') return false;
    if (tok === 'null') return null;
    if (peek() === '(') {
      take('(');
      const args: Val[] = [];
      if (peek() !== ')') { args.push(or()); while (peek() === ',') { take(','); args.push(or()); } }
      take(')');
      if (tok === 'fromJSON') return JSON.parse(String(args[0])) as Val;
      if (tok === 'contains') {
        const [hay, needle] = args;
        return Array.isArray(hay) ? hay.some((x) => eq(x, needle ?? null)) : String(hay).toLowerCase().includes(String(needle).toLowerCase());
      }
      throw new Error(`function ${tok} not supported by this evaluator`);
    }
    return lookup(tok);
  };
  const cmp = (): Val => {
    let v = primary();
    while (peek() === '==' || peek() === '!=') {
      const op = take();
      const r = primary();
      v = op === '==' ? eq(v, r) : !eq(v, r);
    }
    return v;
  };
  const and = (): Val => {
    let v = cmp();
    while (peek() === '&&') { take(); const r = cmp(); v = truthy(v) ? r : v; }
    return v;
  };
  const or = (): Val => {
    let v = and();
    while (peek() === '||') { take(); const r = and(); v = truthy(v) ? v : r; }
    return v;
  };
  const v = or();
  if (p !== t.length) throw new Error(`trailing tokens in ${expr}`);
  return v;
}

/** The runner labels a `runs-on` value resolves to. */
function resolveRunsOn(runsOn: string, ctx: Ctx): string[] {
  const m = /^\$\{\{([\s\S]*)\}\}$/.exec(runsOn.trim());
  const v: Val = m ? evaluate(m[1]!, ctx) : runsOn;
  return (Array.isArray(v) ? v : [v]).map(String);
}

// A self-hosted label set, as the repository variables hold it (docs/SELF-HOSTED-RUNNER.md).
const SELF = '["self-hosted","linux","x64","travelmap"]';
const isSelfHosted = (labels: string[]) => labels.some((l) => l.toLowerCase() === 'self-hosted');
const ctx = (event: string, ref: string, actor = 'owner'): Ctx => ({
  github: { event_name: event, ref, actor, repository: 'owner/repo' },
  vars: { RUNNER: SELF, RUNNER_LIGHT: SELF, RUNNER_DEPLOY: SELF },
});
// A workflow_run event (release-images.yml follows CI): the triggering CI run decides.
const wfRun = (event: string, branch: string, repo = 'owner/repo', vars: Record<string, string> = {}): Ctx => ({
  github: {
    event_name: 'workflow_run', ref: 'refs/heads/main', actor: 'owner', repository: 'owner/repo',
    event: { workflow_run: { event, head_branch: branch, head_repository: { full_name: repo } } },
  },
  vars: { RUNNER: SELF, RUNNER_LIGHT: SELF, RUNNER_DEPLOY: SELF, ...vars },
});

const UNTRUSTED: Array<[string, Ctx]> = [
  ['a pull request', ctx('pull_request', 'refs/pull/7/merge')],
  ['a Dependabot pull request', ctx('pull_request', 'refs/pull/8/merge', 'dependabot[bot]')],
  ['a Dependabot push to its own branch', ctx('push', 'refs/heads/dependabot/npm_and_yarn/x', 'dependabot[bot]')],
  ['a Dependabot event on main', ctx('push', 'refs/heads/main', 'dependabot[bot]')],
  ['a push to a feature branch', ctx('push', 'refs/heads/feature/x')],
  ['a manual run of a feature branch', ctx('workflow_dispatch', 'refs/heads/feature/x')],
  ['a pull request whose head is called main', ctx('pull_request', 'refs/heads/main')],
  ['a CI run of a pull request (workflow_run)', wfRun('pull_request', 'feature/x', 'owner/repo', { MAIN_BUILD_ON_GITHUB: 'true' })],
  ['a CI run of a fork branch called main (workflow_run)', wfRun('push', 'main', 'evil/repo', { MAIN_BUILD_ON_GITHUB: 'true' })],
  ['a CI run of main before the owner turned releases on', wfRun('push', 'main')],
];
const TRUSTED: Array<[string, Ctx]> = [
  ['a push to main', ctx('push', 'refs/heads/main')],
  ['the weekly run of main', ctx('schedule', 'refs/heads/main')],
  ['a manual run of main', ctx('workflow_dispatch', 'refs/heads/main')],
];

const jobsOf = (file: string) => Object.entries(load(file).jobs).map(([name, job]) => [file, name, job] as const);
const ALL_JOBS = ALL.flatMap(jobsOf);

describe('the evaluator itself', () => {
  it('follows the GitHub rules the workflows rely on', () => {
    expect(evaluate("'' || 'b'", {})).toBe('b');
    expect(evaluate("'a' && 'b'", {})).toBe('b');
    expect(evaluate("vars.X || 'd'", { vars: {} })).toBe('d');
    expect(evaluate("github.actor != 'dependabot[bot]'", { github: { actor: 'Dependabot[bot]' } })).toBe(false);
    expect(evaluate("fromJSON('[\"a\",\"b\"]')", {})).toEqual(['a', 'b']);
    expect(evaluate("!('a' == 'b') && 'x'", {})).toBe('x');
  });
});

describe('runner trust: pull requests and Dependabot never reach the self-hosted runner (A1, OPS-04)', () => {
  it('finds jobs in every workflow', () => {
    expect(ALL_JOBS.length).toBeGreaterThan(15);
  });

  for (const [why, c] of UNTRUSTED) {
    it.each(ALL_JOBS.map(([f, n, j]) => [`${f}:${n}`, j] as const))(`%s runs GitHub-hosted for ${why}`, (_id, job) => {
      const labels = resolveRunsOn(String(job['runs-on']), c);
      expect(isSelfHosted(labels), labels.join(',')).toBe(false);
    });
  }

  it('the jobs that used to run self-hosted still do for trusted runs of main', () => {
    const switchable = ALL_JOBS.filter(([f, , j]) => String(j['runs-on']).includes('vars.RUNNER') && f !== 'release-images.yml');
    expect(switchable.length).toBeGreaterThan(10);
    for (const [why, c] of TRUSTED) {
      for (const [f, n, j] of switchable) {
        expect(isSelfHosted(resolveRunsOn(String(j['runs-on']), c)), `${f}:${n} on ${why}`).toBe(true);
      }
    }
  });

  it('with the runner variables unset every job is GitHub-hosted, even on main', () => {
    const none: Ctx = { github: { event_name: 'push', ref: 'refs/heads/main', actor: 'owner' }, vars: {} };
    for (const [f, n, j] of ALL_JOBS) expect(resolveRunsOn(String(j['runs-on']), none), `${f}:${n}`).toEqual([expect.stringMatching(/^ubuntu-/)]);
  });
});

describe('main off the production host behind MAIN_BUILD_ON_GITHUB (OPS-01)', () => {
  const on = (c: Ctx): Ctx => ({ ...c, vars: { ...(c.vars as Record<string, Val>), MAIN_BUILD_ON_GITHUB: 'true' } });

  it('with the variable set, every build and test job of main is GitHub-hosted', () => {
    for (const [why, c] of TRUSTED) {
      for (const [f, n, j] of ALL_JOBS.filter(([file]) => file !== 'release-images.yml')) {
        expect(isSelfHosted(resolveRunsOn(String(j['runs-on']), on(c))), `${f}:${n} on ${why}`).toBe(false);
      }
    }
  });

  it('the only job left on the host is the release hand-off, and only for a CI run of main of this repository', () => {
    const release = load('release-images.yml').jobs;
    const trusted = wfRun('push', 'main', 'owner/repo', { MAIN_BUILD_ON_GITHUB: 'true' });
    expect(isSelfHosted(resolveRunsOn(String(release['deploy']!['runs-on']), trusted))).toBe(true);
    expect(isSelfHosted(resolveRunsOn(String(release['build']!['runs-on']), trusted))).toBe(false);
    // The variable is the gate: unset, even the hand-off would not land on the host.
    expect(isSelfHosted(resolveRunsOn(String(release['deploy']!['runs-on']), wfRun('push', 'main')))).toBe(false);
  });
});

describe('no install runs lifecycle scripts on a runner that can be self-hosted (OPS-04)', () => {
  // Every workflow, also the GitHub-hosted ones: a job moved to the self-hosted runner later keeps the flag.
  const steps = ALL_JOBS.flatMap(([f, n, j]) => (j.steps ?? []).map((s) => [`${f}:${n}`, s] as const));

  it('finds the install steps', () => {
    expect(steps.filter(([, s]) => /\bnpm (ci|i|install)\b/.test(s.run ?? '')).length).toBeGreaterThan(20);
  });

  it.each(steps.filter(([, s]) => /\bnpm (ci|i|install)\b/.test(s.run ?? '')))('%s: every npm install line carries --ignore-scripts', (_id, step) => {
    for (const line of step.run!.split('\n').filter((l) => /\bnpm (ci|i|install)\b/.test(l) && !l.trim().startsWith('#'))) {
      expect(line).toContain('--ignore-scripts');
    }
  });

  it.each(steps.filter(([, s]) => /\bnpx (--yes|-y)\b/.test(s.run ?? '')))('%s: an npx that installs on the fly runs with npm_config_ignore_scripts', (_id, step) => {
    expect(step.env?.['npm_config_ignore_scripts']).toBe('true');
  });

  it('no workflow rebuilds or reinstalls packages behind the flag', () => {
    for (const [id, s] of steps) expect(s.run ?? '', id).not.toMatch(/\bnpm (rebuild|install-ci-test|it)\b|--foreground-scripts/);
  });

  it('dependabot waits a week before proposing a release (cooldown), a month for a major npm release', () => {
    const cfg = parse(readFileSync(resolve(WF_DIR, '../dependabot.yml'), 'utf8')) as {
      updates: Array<{ 'package-ecosystem': string; cooldown?: Record<string, number> }>;
    };
    for (const u of cfg.updates) expect(u.cooldown?.['default-days'], u['package-ecosystem']).toBeGreaterThanOrEqual(7);
    expect(cfg.updates.find((u) => u['package-ecosystem'] === 'npm')!.cooldown?.['semver-major-days']).toBeGreaterThanOrEqual(30);
  });
});
