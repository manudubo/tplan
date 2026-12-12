// @vitest-environment node
// Audit 2026-12-12, annex 13 (Frente 1: 1.1, 1.2), A1, OPS-01, OPS-04: the repository agents (agent-*.yml) run on
// GitHub-hosted runners, with no permission by default, actions pinned by SHA to the pins the other workflows
// already use, an enable gate on every job, never on pull_request_target and never merging by themselves. Each rule
// is a checker over the parsed YAML; the checkers are also run on broken copies, so a rule that stops catching its
// case fails here too.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import { parse } from 'yaml';

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  if?: string;
  needs?: string | string[];
  'runs-on'?: unknown;
  'timeout-minutes'?: number;
  permissions?: unknown;
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions?: unknown;
  jobs: Record<string, Job>;
}

const ROOT = resolve(__dirname, '../..');
const WF_DIR = join(ROOT, '.github/workflows');
const ALL = readdirSync(WF_DIR).filter((f) => f.endsWith('.yml'));
const AGENTS = ALL.filter((f) => f.startsWith('agent-'));
const raw = (f: string) => readFileSync(join(WF_DIR, f), 'utf8');
const load = (f: string) => parse(raw(f)) as Workflow;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const GATES: Record<string, string> = {
  'agent-pr-review.yml': "vars.AGENT_PR_REVIEW_ENABLED == 'true'",
  'agent-deps-update.yml': "vars.AGENT_DEPS_UPDATE_ENABLED == 'true'",
};
const SHA_REF = /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/;
// The pins the non-agent workflows already use: an agent adds no new third-party code to the supply chain.
const KNOWN_PINS = new Set(
  ALL.filter((f) => !f.startsWith('agent-')).flatMap((f) => Object.values(load(f).jobs).flatMap((j) => (j.steps ?? []).map((s) => s.uses).filter(Boolean) as string[])),
);
const writes = (p: unknown) => Object.entries((p ?? {}) as Record<string, string>).filter(([, v]) => v === 'write').map(([k]) => k).sort();
const clauses = (cond: string | undefined) => String(cond ?? '').replace(/^\$\{\{|\}\}$/g, '').split('&&').map((c) => c.replace(/\s+/g, ' ').trim());
const secretsIn = (j: Job) => [...new Set([...JSON.stringify(j).matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]!))].sort();

// --- the checkers -----------------------------------------------------------------------------------------------
function selfHosted(wf: Workflow): string[] {
  return Object.entries(wf.jobs).filter(([, j]) => typeof j['runs-on'] !== 'string' || !/^ubuntu-[\w.]+$/.test(j['runs-on'] as string)).map(([n]) => n);
}
function topLevelNotEmpty(wf: Workflow): boolean {
  return !(wf.permissions !== null && typeof wf.permissions === 'object' && Object.keys(wf.permissions as object).length === 0);
}
function unpinned(wf: Workflow): string[] {
  return Object.values(wf.jobs).flatMap((j) => j.steps.map((s) => s.uses).filter((u): u is string => !!u && (!SHA_REF.test(u) || !KNOWN_PINS.has(u))));
}
function ungated(wf: Workflow, gate: string): string[] {
  return Object.entries(wf.jobs).filter(([, j]) => !clauses(j.if).includes(gate)).map(([n]) => n);
}
function usesTarget(wf: Workflow, text: string): boolean {
  return 'pull_request_target' in (wf.on ?? {}) || 'workflow_run' in (wf.on ?? {}) || /pull_request_target/.test(text);
}
// Comments are gone after parsing, so this looks at what runs, not at what the header explains.
function merges(wf: Workflow): boolean {
  return /merge|--auto\b|enablePullRequestAutoMerge|auto_merge/i.test(JSON.stringify(wf));
}

describe('agent workflows inventory', () => {
  it('finds the two agents, each with its gate', () => {
    expect(AGENTS.sort()).toEqual(Object.keys(GATES).sort());
  });
});

describe.each(AGENTS)('%s: least privilege and off by default', (file) => {
  const wf = load(file);

  it('runs every job on a GitHub-hosted runner, never self-hosted or switchable to it', () => {
    expect(selfHosted(wf)).toEqual([]);
    expect(JSON.stringify(wf)).not.toMatch(/self-hosted|vars\.RUNNER/);
  });

  it('grants nothing at the top level (permissions: {})', () => {
    expect(topLevelNotEmpty(wf)).toBe(false);
  });

  it('pins every action by full commit SHA, to a pin the other workflows already use', () => {
    expect(unpinned(wf)).toEqual([]);
    expect(Object.values(wf.jobs).flatMap((j) => j.steps.filter((s) => s.uses)).length).toBeGreaterThan(2);
  });

  it('every job requires the enable variable', () => {
    expect(ungated(wf, GATES[file]!)).toEqual([]);
  });

  it('never runs on pull_request_target or workflow_run', () => {
    expect(usesTarget(wf, raw(file))).toBe(false);
  });

  it('never merges and never turns on merging by itself', () => {
    expect(merges(wf)).toBe(false);
  });

  it('every job has a timeout, and no run line expands an expression (script injection)', () => {
    for (const [n, j] of Object.entries(wf.jobs)) {
      expect(j['timeout-minutes'], n).toBeGreaterThan(0);
      expect(j['timeout-minutes'], n).toBeLessThanOrEqual(30);
      for (const s of j.steps) expect(s.run ?? '', `${n}: ${s.name}`).not.toContain('${{');
    }
  });

  it('every checkout leaves no token on disk', () => {
    for (const j of Object.values(wf.jobs)) {
      for (const s of j.steps.filter((x) => x.uses?.startsWith('actions/checkout@'))) expect(s.with?.['persist-credentials']).toBe(false);
    }
  });
});

describe('the checkers catch what they guard (run on broken copies)', () => {
  const good = load('agent-pr-review.yml');
  const firstJob = (wf: Workflow) => Object.values(wf.jobs)[0]!;

  it('a self-hosted or switchable runner', () => {
    for (const bad of ['self-hosted', "${{ fromJSON(vars.RUNNER || '\"ubuntu-latest\"') }}", ['self-hosted', 'linux']]) {
      const wf = clone(good);
      firstJob(wf)['runs-on'] = bad;
      expect(selfHosted(wf), JSON.stringify(bad)).toEqual(['review']);
    }
  });

  it('top-level permissions that are missing or not empty', () => {
    const wf = clone(good);
    wf.permissions = { contents: 'read' };
    expect(topLevelNotEmpty(wf)).toBe(true);
    delete wf.permissions;
    expect(topLevelNotEmpty(wf)).toBe(true);
    wf.permissions = 'read-all';
    expect(topLevelNotEmpty(wf)).toBe(true);
  });

  it('an action by tag, by short SHA or by a SHA no other workflow uses', () => {
    for (const bad of ['actions/checkout@v7', 'actions/checkout@3d3c42e', `someone/action@${'a'.repeat(40)}`]) {
      const wf = clone(good);
      firstJob(wf).steps[0]!.uses = bad;
      expect(unpinned(wf), bad).toEqual([bad]);
    }
  });

  it('a job without the gate, or with the gate only inside an OR', () => {
    const wf = clone(good);
    wf.jobs['publish']!.if = "github.event.pull_request.head.repo.full_name == github.repository";
    expect(ungated(wf, GATES['agent-pr-review.yml']!)).toEqual(['publish']);
    wf.jobs['publish']!.if = "vars.AGENT_PR_REVIEW_ENABLED == 'true' || github.actor == 'x'";
    expect(ungated(wf, GATES['agent-pr-review.yml']!)).toEqual(['publish']);
  });

  it('pull_request_target as a trigger', () => {
    const wf = clone(good);
    wf.on = { pull_request_target: { types: ['opened'] } };
    expect(usesTarget(wf, '')).toBe(true);
  });

  it('anything that merges or turns on merging', () => {
    for (const run of ['gh pr merge 1 --squash', 'gh pr edit 1 --auto', 'gh api graphql -f query=enablePullRequestAutoMerge']) {
      const wf = clone(good);
      firstJob(wf).steps.push({ run });
      expect(merges(wf), run).toBe(true);
    }
  });
});

describe('agent-pr-review.yml: the diff is data, only the publisher writes', () => {
  const wf = load('agent-pr-review.yml');
  const review = wf.jobs['review']!;
  const publish = wf.jobs['publish']!;

  it('runs on pull_request only', () => {
    expect(Object.keys(wf.on)).toEqual(['pull_request']);
  });

  it('skips forks, Dependabot, drafts and the agents:off label', () => {
    const c = clauses(review.if);
    expect(c).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    expect(c).toContain("github.actor != 'dependabot[bot]'");
    expect(c).toContain('!github.event.pull_request.draft');
    expect(c).toContain("!contains(github.event.pull_request.labels.*.name, 'agents:off')");
    expect(clauses(publish.if)).toContain('github.event.pull_request.head.repo.full_name == github.repository');
  });

  it('the review job only reads; the publish job is the only writer, and only of pull requests', () => {
    expect(review.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(publish.permissions).toEqual({ contents: 'read', 'pull-requests': 'write' });
    expect(publish.needs).toBe('review');
  });

  it('the API key reaches only the model step of the review job, and the publisher holds no secret', () => {
    expect(secretsIn(review)).toEqual(['AGENT_PR_REVIEW_API_KEY']);
    expect(secretsIn(publish)).toEqual([]);
    const withKey = review.steps.filter((s) => JSON.stringify(s).includes('secrets.'));
    expect(withKey.map((s) => s.run)).toEqual(['node scripts/agents/pr-review.mjs "$RUNNER_TEMP/pr.diff" "$RUNNER_TEMP/review.json"']);
    expect(JSON.stringify(withKey)).not.toMatch(/echo|cat |printenv|set -x/);
  });

  it('runs the scripts of the base commit, never the pull request head, and installs nothing', () => {
    for (const j of [review, publish]) {
      const checkout = j.steps.find((s) => s.uses?.startsWith('actions/checkout@'))!;
      expect(checkout.with?.['ref']).toBe('${{ github.event.pull_request.base.sha }}');
      expect(JSON.stringify(j)).not.toMatch(/head\.sha|head\.ref|npm (ci|i|install)\b|npx /);
    }
  });

  it('the validated review crosses as a short-lived artifact', () => {
    const up = review.steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'))!;
    expect(up.with?.['retention-days']).toBe(1);
    expect(up.with?.['path']).toBe('${{ runner.temp }}/review.json');
  });
});

describe('agent-deps-update.yml: complements Dependabot, only the PR job writes', () => {
  const wf = load('agent-deps-update.yml');
  const prepare = wf.jobs['prepare']!;
  const openPr = wf.jobs['open-pr']!;

  it('runs on a schedule and by hand, from main', () => {
    expect(Object.keys(wf.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
    expect(clauses(prepare.if)).toContain("github.ref == 'refs/heads/main'");
  });

  it('prepare only reads; open-pr is the only job with contents and pull-requests write', () => {
    expect(prepare.permissions).toEqual({ contents: 'read' });
    expect(writes(openPr.permissions)).toEqual(['contents', 'pull-requests']);
    expect(openPr.permissions).toEqual({ contents: 'write', 'pull-requests': 'write' });
    expect(openPr.needs).toBe('prepare');
  });

  it('holds no secret', () => {
    expect(secretsIn(prepare)).toEqual([]);
    expect(secretsIn(openPr)).toEqual([]);
  });

  it('updates the lockfiles through the guard, installs without scripts and runs typecheck and tests', () => {
    const runs = prepare.steps.map((s) => s.run ?? '').join('\n');
    expect(runs).toContain('node scripts/agents/deps-guard.mjs update .');
    expect(runs).toContain('node scripts/agents/deps-guard.mjs check');
    expect(runs).toContain('npm audit signatures');
    expect(runs).toMatch(/npm run typecheck --workspace=frontend[\s\S]*npm run typecheck --workspace=backend[\s\S]*npm run test:run --workspace=frontend/);
    for (const line of runs.split('\n').filter((l) => /\bnpm (ci|i|install|update)\b/.test(l))) expect(line).toContain('--ignore-scripts');
  });

  it('the job that writes installs and runs no package code', () => {
    const runs = openPr.steps.filter((s) => s.run).map((s) => s.run).join('\n');
    expect(runs).toBe('node scripts/agents/deps-open-pr.mjs "$RUNNER_TEMP/lockfiles"');
    expect(openPr.steps.find((s) => s.run)!.env?.['GH_TOKEN']).toBe('${{ github.token }}');
  });

  it('Dependabot is configured and the agent keeps its Playwright hold', () => {
    const dep = readFileSync(join(ROOT, '.github/dependabot.yml'), 'utf8');
    expect(dep).toMatch(/dependency-name: '@playwright\/test'/);
    expect(readFileSync(join(ROOT, 'scripts/agents/deps-guard.mjs'), 'utf8')).toMatch(/HOLD = \['@playwright\/test'/);
  });
});

describe('agent scripts never merge, approve or turn on merging', () => {
  const dir = join(ROOT, 'scripts/agents');
  const files = readdirSync(dir).filter((f) => f.endsWith('.mjs') && !f.endsWith('.test.mjs'));

  it.each(files)('%s', (f) => {
    const code = readFileSync(join(dir, f), 'utf8').replace(/^\s*(\*|\/\/|\/\*\*).*$/gm, '');
    expect(code).not.toMatch(/\/merge\b|\/reviews\b|APPROVE|auto_merge|enablePullRequestAutoMerge|--auto\b|gh pr merge/);
  });
});

describe('docs/design/agentes-repo.md tells the owner how to turn the agents on and off', () => {
  const doc = readFileSync(join(ROOT, 'docs/design/agentes-repo.md'), 'utf8');

  it('names every variable and secret the workflows read', () => {
    const names = new Set(AGENTS.flatMap((f) => [...raw(f).matchAll(/(?:vars|secrets)\.([A-Z0-9_]+)/g)].map((m) => m[1]!)));
    expect(names.size).toBeGreaterThanOrEqual(4);
    for (const n of names) expect(doc, n).toContain(n);
  });

  it('each workflow points to it', () => {
    for (const f of AGENTS) expect(raw(f), f).toContain('docs/design/agentes-repo.md');
  });
});
