// @vitest-environment node
// UX review in CI (audit 2026-12-12 annex 13 "UX con Playwright", roadmap 10 step 5, docs/practices/ux-review-ci.md): the
// workflow .github/workflows/ux-review.yml follows the same rules as the repository agents. GitHub-hosted runners only (A1,
// OPS-01), off until the owner sets UX_REVIEW_ENABLED, no permission by default, the job that runs the pull request's code
// writes nothing, the comment job writes only pull requests, holds no secret, installs nothing and reads only the validated
// summary, actions pinned by full SHA to pins the other workflows already use, short artifact retention, never a fork. Each
// rule is a checker over the parsed YAML, and the checkers also run on broken copies, so a rule that stops catching its case
// fails here too.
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
const FILE = 'ux-review.yml';
const raw = (f: string) => readFileSync(join(WF_DIR, f), 'utf8');
const load = (f: string) => parse(raw(f)) as Workflow;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const wf = load(FILE);

const GATE = "vars.UX_REVIEW_ENABLED == 'true'";
const SHA_REF = /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/;
// The pins of every other workflow: the review adds no new third-party code to the supply chain.
const KNOWN_PINS = new Set(
  readdirSync(WF_DIR).filter((f) => f.endsWith('.yml') && f !== FILE)
    .flatMap((f) => Object.values(load(f).jobs).flatMap((j) => (j.steps ?? []).map((s) => s.uses).filter(Boolean) as string[])),
);
const clauses = (cond: string | undefined) => String(cond ?? '').replace(/^\$\{\{|\}\}$/g, '').split('&&').map((c) => c.replace(/\s+/g, ' ').trim());
const writes = (p: unknown) => Object.entries((p ?? {}) as Record<string, string>).filter(([, v]) => v === 'write').map(([k]) => k).sort();

// --- the checkers -----------------------------------------------------------------------------------------------
function notGithubHosted(w: Workflow): string[] {
  return Object.entries(w.jobs).filter(([, j]) => typeof j['runs-on'] !== 'string' || !/^ubuntu-[\w.]+$/.test(j['runs-on'] as string)).map(([n]) => n);
}
function ungated(w: Workflow): string[] {
  return Object.entries(w.jobs).filter(([, j]) => !clauses(j.if).includes(GATE)).map(([n]) => n);
}
function forkable(w: Workflow): string[] {
  return Object.entries(w.jobs).filter(([, j]) => !clauses(j.if).includes('github.event.pull_request.head.repo.full_name == github.repository')).map(([n]) => n);
}
function unpinned(w: Workflow): string[] {
  return Object.values(w.jobs).flatMap((j) => j.steps.map((s) => s.uses).filter((u): u is string => !!u && (!SHA_REF.test(u) || !KNOWN_PINS.has(u))));
}
function longRetention(w: Workflow): string[] {
  return Object.values(w.jobs).flatMap((j) => j.steps.filter((s) => s.uses?.startsWith('actions/upload-artifact@')))
    .filter((s) => !(Number(s.with?.['retention-days']) >= 1 && Number(s.with?.['retention-days']) <= 3)).map((s) => String(s.with?.['name']));
}
/** Every job's write permissions, keyed by job. */
function jobWrites(w: Workflow): Record<string, string[]> {
  return Object.fromEntries(Object.entries(w.jobs).map(([n, j]) => [n, writes(j.permissions)]));
}
/** What the comment job may read from the run: the names of the artifacts it downloads. */
function commentReads(w: Workflow): string[] {
  return w.jobs['comment']!.steps.filter((s) => s.uses?.startsWith('actions/download-artifact@')).map((s) => String(s.with?.['name'] ?? '(all artifacts)'));
}
function installsOrRunsForeignCode(j: Job): string[] {
  return j.steps.filter((s) => s.run && !/^node scripts\/ux-review\/publish-comment\.mjs /.test(s.run)).map((s) => s.run!);
}

describe('ux-review.yml: GitHub-hosted, off by default, least privilege', () => {
  it('has exactly the shots and comment jobs, comment after shots', () => {
    expect(Object.keys(wf.jobs).sort()).toEqual(['comment', 'shots']);
    expect([wf.jobs['comment']!.needs].flat()).toEqual(['shots']);
  });

  it('runs every job on a GitHub-hosted runner, never self-hosted or switchable to it', () => {
    expect(notGithubHosted(wf)).toEqual([]);
    expect(JSON.stringify(wf)).not.toMatch(/self-hosted|vars\.RUNNER/);
  });

  it('every job requires the enable variable (off until the owner sets UX_REVIEW_ENABLED=true)', () => {
    expect(ungated(wf)).toEqual([]);
  });

  it('runs on pull_request only (never pull_request_target or workflow_run), and never for a fork, Dependabot or a draft', () => {
    expect(Object.keys(wf.on)).toEqual(['pull_request']);
    expect(raw(FILE)).not.toMatch(/pull_request_target|workflow_run/);
    expect(forkable(wf)).toEqual([]);
    for (const j of Object.values(wf.jobs)) {
      expect(clauses(j.if)).toContain("github.actor != 'dependabot[bot]'");
      expect(clauses(j.if)).toContain('!github.event.pull_request.draft');
    }
  });

  it('grants nothing at the top level; the shots job writes nothing; the comment job writes only pull requests', () => {
    expect(wf.permissions).toEqual({});
    expect(wf.jobs['shots']!.permissions).toEqual({ contents: 'read' });
    expect(wf.jobs['comment']!.permissions).toEqual({ contents: 'read', 'pull-requests': 'write' });
    expect(jobWrites(wf)).toEqual({ shots: [], comment: ['pull-requests'] });
  });

  it('holds no secret anywhere', () => {
    expect(raw(FILE)).not.toMatch(/secrets\./);
  });

  it('pins every action by full commit SHA, to a pin the other workflows already use', () => {
    expect(unpinned(wf)).toEqual([]);
    expect(Object.values(wf.jobs).flatMap((j) => j.steps.filter((s) => s.uses)).length).toBeGreaterThan(5);
  });

  it('keeps every artifact 1 to 3 days', () => {
    expect(longRetention(wf)).toEqual([]);
    const names = wf.jobs['shots']!.steps.filter((s) => s.uses?.startsWith('actions/upload-artifact@')).map((s) => s.with?.['name']);
    expect(names.sort()).toEqual(['ux-review', 'ux-review-summary']);
  });

  it('every job has a short timeout, every checkout leaves no token on disk, no run line expands an expression', () => {
    for (const [n, j] of Object.entries(wf.jobs)) {
      expect(j['timeout-minutes'], n).toBeGreaterThan(0);
      expect(j['timeout-minutes'], n).toBeLessThanOrEqual(30);
      for (const s of j.steps.filter((x) => x.uses?.startsWith('actions/checkout@'))) expect(s.with?.['persist-credentials']).toBe(false);
      for (const s of j.steps) expect(s.run ?? '', `${n}: ${s.name}`).not.toContain('${{');
    }
  });

  it('never approves, merges, labels or pushes', () => {
    const text = JSON.stringify(wf);
    expect(text).not.toMatch(/gh pr (merge|review|edit)|--auto\b|enablePullRequestAutoMerge|git push|git commit/);
    const publisher = readFileSync(join(ROOT, 'scripts/ux-review/publish-comment.mjs'), 'utf8');
    expect(publisher).not.toMatch(/\/reviews|\/merge|\/labels|approve/i);
  });
});

describe('ux-review.yml: the shots job (runs the pull request code, reports only)', () => {
  const steps = wf.jobs['shots']!.steps;
  const idx = (pred: (s: Step) => boolean) => steps.findIndex(pred);

  it('diffs the merge commit against its base to choose the views (scripts/ux-review/views.mjs)', () => {
    const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'))!;
    expect(checkout.with?.['fetch-depth']).toBe(2);
    const views = steps.find((s) => s.id === 'views')!;
    expect(views.run).toContain('git diff --name-only HEAD^1..HEAD');
    expect(views.run).toContain('node scripts/ux-review/views.mjs');
  });

  it('installs without lifecycle scripts and axe-core at the pinned version', () => {
    const installs = steps.filter((s) => /\bnpm (ci|i|install)\b/.test(s.run ?? ''));
    expect(installs.length).toBe(3);
    for (const s of installs) expect(s.run).toContain('--ignore-scripts');
    expect(steps.some((s) => s.run === 'npm i --no-save --ignore-scripts axe-core@4.12.1')).toBe(true);
  });

  it('builds with the mocked origins of the e2e jobs and the styleguide page, never a real backend or Keycloak', () => {
    const build = steps.find((s) => s.run === 'npm run build:frontend')!;
    expect(build.env?.['VITE_STYLEGUIDE']).toBe('1');
    expect(build.env?.['VITE_API_URL']).toBe('http://localhost:8787/api');
    expect(build.env?.['VITE_KEYCLOAK_URL']).toBe('http://localhost:8080');
    expect(raw(FILE)).not.toMatch(/keycloak-flow\.sh|registration-stack\.sh|docker /);
  });

  it('runs only the review spec, with mocks (SKIP_REAL_AUTH), axe required (CI_AXE) and the chosen views; findings never fail the job', () => {
    const pw = steps.find((s) => (s.run ?? '').includes('npx playwright test'))!;
    expect(pw.run).toBe('npx playwright test --project=chromium e2e/ux-review.spec.ts --retries=0');
    expect(pw.env?.['SKIP_REAL_AUTH']).toBe('true');
    expect(pw.env?.['CI_AXE']).toBe('1');
    expect(pw.env?.['UX_REVIEW_VIEWS']).toBe('${{ steps.views.outputs.views }}');
    expect(pw['continue-on-error']).toBe(true);
  });

  it('uploads everything first, then builds the validated summary and uploads it alone', () => {
    const full = idx((s) => s.with?.['name'] === 'ux-review');
    const build = idx((s) => (s.run ?? '').startsWith('node scripts/ux-review/build-summary.mjs '));
    const summary = idx((s) => s.with?.['name'] === 'ux-review-summary');
    expect(full).toBeGreaterThan(idx((s) => (s.run ?? '').includes('npx playwright test')));
    expect(build).toBeGreaterThan(full);
    expect(summary).toBeGreaterThan(build);
    expect(steps[summary]!.with?.['path']).toBe('${{ runner.temp }}/ux-summary.json');
    expect(steps[build]!.env?.['ARTIFACT_ID']).toBe('${{ steps.full.outputs.artifact-id }}');
    expect(steps[build]!.env?.['HEAD_SHA']).toBe('${{ github.event.pull_request.head.sha }}');
  });
});

describe('ux-review.yml: the comment job reads only the validated summary', () => {
  const job = wf.jobs['comment']!;

  it('downloads only the summary artifact, never the screenshots or all artifacts', () => {
    expect(commentReads(wf)).toEqual(['ux-review-summary']);
  });

  it('checks out the base commit, review scripts only, and runs nothing but the publisher', () => {
    const checkout = job.steps.find((s) => s.uses?.startsWith('actions/checkout@'))!;
    expect(checkout.with?.['ref']).toBe('${{ github.event.pull_request.base.sha }}');
    expect(checkout.with?.['sparse-checkout']).toBe('scripts/ux-review');
    expect(installsOrRunsForeignCode(job)).toEqual([]);
    expect(job.steps.filter((s) => s.run)).toHaveLength(1);
  });

  it('the only token is the job token, in the publisher step', () => {
    const withToken = job.steps.filter((s) => JSON.stringify(s).includes('github.token'));
    expect(withToken).toHaveLength(1);
    expect(withToken[0]!.run).toMatch(/^node scripts\/ux-review\/publish-comment\.mjs /);
  });

  it('the publisher validates the summary with the schema and the base commit view list before writing', () => {
    const src = readFileSync(join(ROOT, 'scripts/ux-review/publish-comment.mjs'), 'utf8');
    const validate = src.indexOf('validateSummary(raw, allowedViews)');
    expect(validate).toBeGreaterThan(-1);
    expect(validate).toBeLessThan(src.indexOf("'POST'"));
    expect(src).toContain('loadMap(JSON.parse(fs.readFileSync(MAP_FILE');
  });
});

describe('ux-review.yml: the review is wired into the rest of the repo', () => {
  it('the script tests run in the test-scripts job of ci.yml', () => {
    const ci = load('ci.yml');
    expect(ci.jobs['test-scripts']!.steps.some((s) => s.run === 'node --test scripts/ux-review/*.test.mjs')).toBe(true);
  });

  it('the spec reads the same view map and the practice doc says the workflow has not run yet', () => {
    expect(readFileSync(join(ROOT, 'tests/e2e/ux-review.spec.ts'), 'utf8')).toContain('scripts/ux-review/view-map.json');
    const doc = readFileSync(join(ROOT, 'docs/practices/ux-review-ci.md'), 'utf8');
    expect(doc).toMatch(/escrito, sin correr/i);
    expect(doc).toContain('UX_REVIEW_ENABLED');
    expect(readFileSync(join(ROOT, 'docs/practices/README.md'), 'utf8')).toContain('[ux-review-ci.md](ux-review-ci.md)');
  });
});

describe('the checkers catch what they guard (run on broken copies)', () => {
  it('a self-hosted or switchable runner', () => {
    for (const bad of ['self-hosted', "${{ fromJSON(vars.RUNNER || '\"ubuntu-24.04\"') }}", ['self-hosted', 'linux']]) {
      const w = clone(wf);
      w.jobs['shots']!['runs-on'] = bad;
      expect(notGithubHosted(w), JSON.stringify(bad)).toEqual(['shots']);
    }
  });

  it('a job without the gate, or with the gate only inside an OR', () => {
    const w = clone(wf);
    w.jobs['comment']!.if = 'github.event.pull_request.head.repo.full_name == github.repository';
    expect(ungated(w)).toEqual(['comment']);
    w.jobs['comment']!.if = `${GATE} || github.actor == 'x'`;
    expect(ungated(w)).toEqual(['comment']);
  });

  it('a job that would run for a fork', () => {
    const w = clone(wf);
    w.jobs['shots']!.if = GATE;
    expect(forkable(w)).toEqual(['shots']);
  });

  it('an action by tag, by short SHA or by a SHA no other workflow uses', () => {
    for (const bad of ['actions/checkout@v7', 'actions/checkout@3d3c42e', `someone/action@${'a'.repeat(40)}`]) {
      const w = clone(wf);
      w.jobs['shots']!.steps[0]!.uses = bad;
      expect(unpinned(w), bad).toEqual([bad]);
    }
  });

  it('an artifact kept longer than three days, or with no retention', () => {
    const w = clone(wf);
    const up = w.jobs['shots']!.steps.find((s) => s.with?.['name'] === 'ux-review')!;
    up.with!['retention-days'] = 14;
    expect(longRetention(w)).toEqual(['ux-review']);
    delete up.with!['retention-days'];
    expect(longRetention(w)).toEqual(['ux-review']);
  });

  it('a write permission on the shots job', () => {
    const w = clone(wf);
    w.jobs['shots']!.permissions = { contents: 'write' };
    expect(jobWrites(w)['shots']).toEqual(['contents']);
  });

  it('a comment job that downloads the screenshots or every artifact', () => {
    const w = clone(wf);
    const dl = w.jobs['comment']!.steps.find((s) => s.uses?.startsWith('actions/download-artifact@'))!;
    dl.with!['name'] = 'ux-review';
    expect(commentReads(w)).toEqual(['ux-review']);
    delete dl.with!['name'];
    expect(commentReads(w)).toEqual(['(all artifacts)']);
  });

  it('a comment job that installs or runs anything else', () => {
    const w = clone(wf);
    w.jobs['comment']!.steps.push({ run: 'npm ci' }, { run: 'node scripts/ux-review/build-summary.mjs x y' });
    expect(installsOrRunsForeignCode(w.jobs['comment']!)).toEqual(['npm ci', 'node scripts/ux-review/build-summary.mjs x y']);
  });
});
