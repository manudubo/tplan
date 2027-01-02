// @vitest-environment node
// Repo variable RUNNER flips CI to a self-hosted runner (docs/SELF-HOSTED-RUNNER.md) without
// editing the workflows. Parses the real YAML, like workflows.test.ts.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import { parse } from 'yaml';

const WF_DIR = resolve(__dirname, '../../.github/workflows');
// Audit 2026-12-12 (A1, OPS-04): the self-hosted runner only for trusted runs of main, never a pull request or Dependabot
// (frontend/tests/workflows-runner-trust.test.ts evaluates the expression).
// OPS-01: the repository variable MAIN_BUILD_ON_GITHUB=true takes main off the host as well (release-images.yml).
const TRUSTED_MAIN = "github.ref == 'refs/heads/main' && github.actor != 'dependabot[bot]' && vars.MAIN_BUILD_ON_GITHUB != 'true' && (github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')";
const RUNS_ON = '${{ fromJSON((' + TRUSTED_MAIN + ' && vars.RUNNER) || \'"ubuntu-24.04"\') }}';
const RUNS_ON_LIGHT = '${{ fromJSON((' + TRUSTED_MAIN + ' && (vars.RUNNER_LIGHT || vars.RUNNER)) || \'"ubuntu-24.04"\') }}';
// The jobs that bind port 5173 (preview server) and, for idp-flow, fixed `--network host` containers: they
// must never overlap, so they all stay on the one RUNNER. Every other job uses a port of its own (5432 test-backend,
// 4173 accessibility, 28099/39000 test-scripts) or none, so it may run at the same time on the second runner.
const HEAVY = new Set(['ci.yml:e2e', 'ci.yml:e2e-prodflags', 'ci.yml:e2e-webkit', 'ci.yml:e2e-mobile', 'ci.yml:e2e-selfhost', 'keycloak-flow.yml:idp-flow', 'visual-baselines.yml:visual']);
const WITH_DEPS = "${{ runner.environment == 'github-hosted' && '--with-deps ' || '' }}";

interface Job {
  'runs-on'?: string;
  steps: { name?: string; run?: string }[];
}
const load = (f: string) => parse(readFileSync(join(WF_DIR, f), 'utf8')) as { jobs: Record<string, Job> };
const raw = (f: string) => readFileSync(join(WF_DIR, f), 'utf8');

const SWITCHABLE = ['ci.yml', 'security.yml', 'keycloak-flow.yml', 'visual-baselines.yml'];
const DEPLOYS = ['deploy-frontend.yml', 'deploy-backend.yml'];

describe('runner switch', () => {
  it.each(SWITCHABLE)('%s: port-sharing jobs take runs-on from vars.RUNNER, the others from vars.RUNNER_LIGHT then vars.RUNNER, default GitHub-hosted', (file) => {
    const jobs = Object.entries(load(file).jobs);
    expect(jobs.length).toBeGreaterThan(0);
    for (const [name, job] of jobs) {
      const want = HEAVY.has(`${file}:${name}`) ? RUNS_ON : RUNS_ON_LIGHT;
      expect(job['runs-on'], `${file}:${name}`).toBe(want);
    }
  });

  it.each(DEPLOYS)('%s: deploys stay on GitHub-hosted runners (Pages publish, secrets)', (file) => {
    for (const [name, job] of Object.entries(load(file).jobs)) {
      expect(job['runs-on'], `${file}:${name}`).toBe('ubuntu-latest');
    }
  });

  it.each(SWITCHABLE)('%s: the npm cache of setup-node is GitHub-hosted only (self-hosted disks keep ~/.npm)', (file) => {
    // actions/cache restores and re-uploads the npm cache through GitHub on every job (about 70 s here), while a
    // self-hosted runner already has it on disk.
    const lines = raw(file).split('\n').filter((l) => /^\s+cache: /.test(l) && !l.includes('actions/cache'));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l.trim()).toBe("cache: ${{ runner.environment == 'github-hosted' && 'npm' || '' }}");
  });

  it.each(SWITCHABLE)('%s: playwright --with-deps (needs root) only on GitHub-hosted runners', (file) => {
    const lines = raw(file).split('\n').filter((l) => l.includes('playwright install'));
    for (const line of lines) {
      expect(line).toContain(WITH_DEPS);
      expect(line.replace(WITH_DEPS, '')).not.toContain('--with-deps');
    }
  });

  it('no workflow uses pull_request_target or sudo (the self-hosted runner is unprivileged)', () => {
    for (const file of readdirSync(WF_DIR).filter((f) => f.endsWith('.yml'))) {
      expect(raw(file), file).not.toMatch(/pull_request_target/);
      expect(raw(file), file).not.toMatch(/\bsudo\b/);
    }
  });

  it('ci test-scripts fails early when shellcheck or docker is missing on the runner', () => {
    const step = load('ci.yml').jobs['test-scripts']!.steps.find((s) => s.name?.startsWith('Require shellcheck'));
    expect(step?.run).toMatch(/shellcheck docker/);
  });
});
