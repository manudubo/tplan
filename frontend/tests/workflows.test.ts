// @vitest-environment node
// Review M1/M2/N2: deploy gating and supply-chain pins in the GitHub Actions
// workflows. Parses the real YAML (not regexes over text) and, for the
// deploy-backend configuration gate, executes the step's shell script with
// every secret combination.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { spawnSync } from 'child_process';
import { parse } from 'yaml';

const WF_DIR = resolve(__dirname, '../../.github/workflows');

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  if?: string;
  'runs-on'?: string;
  'timeout-minutes'?: number;
  env?: Record<string, string>;
  steps: Step[];
  permissions?: unknown;
}
interface Workflow {
  name?: string;
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

function load(name: string): Workflow {
  return parse(readFileSync(join(WF_DIR, name), 'utf8')) as Workflow;
}

// Self-hosted switch: repo variable RUNNER holds a JSON runs-on value; unset means GitHub-hosted.
// Audit 2026-12-12 (A1, OPS-04): the self-hosted runner only for trusted runs of main, never a pull request or Dependabot
// (frontend/tests/workflows-runner-trust.test.ts evaluates the expression).
const TRUSTED_MAIN = "github.ref == 'refs/heads/main' && github.actor != 'dependabot[bot]' && vars.MAIN_BUILD_ON_GITHUB != 'true' && (github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')";
const RUNS_ON = '${{ fromJSON((' + TRUSTED_MAIN + ' && vars.RUNNER) || \'"ubuntu-24.04"\') }}';
// `--with-deps` needs root (apt): only on GitHub-hosted runners; the self-hosted installer does it.
const WITH_DEPS = "${{ runner.environment == 'github-hosted' && '--with-deps ' || '' }}";

const ALL = readdirSync(WF_DIR).filter((f) => f.endsWith('.yml'));
const DEPLOYS = ['deploy-frontend.yml', 'deploy-backend.yml', 'release-images.yml'];

/** Split a `&&`-only condition into normalised clauses; fail on `||` or `!`. */
function andClauses(cond: string | undefined): string[] {
  expect(cond, 'job must have an if: condition').toBeTruthy();
  const c = cond!.replace(/^\$\{\{|\}\}$/g, '').replace(/\s+/g, ' ').trim();
  expect(c).not.toMatch(/\|\||!(?!=)/);
  return c.split('&&').map((s) => s.trim());
}

describe('workflow inventory', () => {
  it('finds the fourteen workflows', () => {
    expect(ALL.sort()).toEqual(['agent-deps-update.yml', 'agent-pr-review.yml', 'ci.yml', 'deploy-backend.yml', 'deploy-frontend.yml', 'keycloak-flow.yml', 'qa-continuous-audit.yml', 'release-images.yml', 'security.yml', 'upgrade-compat.yml', 'ux-review.yml', 'visual-baselines.yml', 'web-vitals.yml', 'zap-baseline.yml']);
  });
});

describe.each(DEPLOYS)('%s: only same-repo pushes to main deploy (M2)', (file) => {
  const wf = load(file);

  it('is triggered by a completed CI run on main', () => {
    expect(wf.on).toEqual({ workflow_run: { workflows: ['CI'], branches: ['main'], types: ['completed'] } });
  });

  it.each(Object.keys(wf.jobs))('job %s requires success, push event, main branch and the same repository', (job) => {
    const clauses = andClauses(wf.jobs[job]!.if);
    expect(clauses).toEqual(
      expect.arrayContaining([
        "github.event.workflow_run.conclusion == 'success'",
        "github.event.workflow_run.event == 'push'",
        "github.event.workflow_run.head_branch == 'main'",
        'github.event.workflow_run.head_repository.full_name == github.repository',
      ]),
    );
  });

  it('checks out exactly the CI-tested commit without persisting the token', () => {
    const checkout = Object.values(wf.jobs).flatMap((j) => j.steps).find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['ref']).toBe('${{ github.event.workflow_run.head_sha }}');
    expect(checkout?.with?.['persist-credentials']).toBe(false);
  });
});

describe('deploy-frontend: build/deploy split and secrets-scan gate (CI-01, CI-02)', () => {
  const wf = load('deploy-frontend.yml');
  const needs = (j: string): string[] => [(wf.jobs[j] as unknown as { needs?: string | string[] }).needs ?? []].flat();

  it('has exactly the secrets-scan, build and deploy jobs', () => {
    expect(Object.keys(wf.jobs).sort()).toEqual(['build', 'deploy', 'secrets-scan']);
  });

  it('build waits for the scan; deploy waits for both the scan and the build', () => {
    expect(needs('build')).toContain('secrets-scan');
    expect(needs('deploy')).toEqual(expect.arrayContaining(['secrets-scan', 'build']));
  });

  it('build uploads the Pages artifact and never deploys', () => {
    const uses = wf.jobs['build']!.steps.map((s) => s.uses ?? '');
    expect(uses.some((u) => u.startsWith('actions/upload-pages-artifact@'))).toBe(true);
    expect(uses.some((u) => u.startsWith('actions/deploy-pages@'))).toBe(false);
  });

  it('deploy runs no repository code: no checkout, no run steps', () => {
    for (const s of wf.jobs['deploy']!.steps) {
      expect(s.run).toBeUndefined();
      expect(s.uses ?? '').not.toMatch(/^actions\/(checkout|setup-node)@/);
    }
    expect(wf.jobs['deploy']!.steps.some((s) => s.uses?.startsWith('actions/deploy-pages@'))).toBe(true);
  });

  it('the in-workflow scan is the same pinned, checksum-verified gitleaks as security.yml', () => {
    const mine = wf.jobs['secrets-scan']!.steps;
    const theirs = load('security.yml').jobs['gitleaks']!.steps;
    const install = (steps: Step[]) => steps.find((s) => s.name === 'Install gitleaks')!;
    expect(install(mine).env).toEqual(install(theirs).env);
    expect(install(mine).run).toBe(install(theirs).run);
    const detect = mine.find((s) => (s.run ?? '').includes('gitleaks detect'))!;
    expect(detect.run).toContain('--source .');
    expect(detect.run).not.toMatch(/--no-git/);
    expect(JSON.stringify(wf.jobs['secrets-scan'])).not.toContain('continue-on-error');
  });

  it('scans the full history of the CI-tested commit', () => {
    const checkout = wf.jobs['secrets-scan']!.steps.find((s) => s.uses?.startsWith('actions/checkout@'))!;
    expect(checkout.with?.['ref']).toBe('${{ github.event.workflow_run.head_sha }}');
    expect(checkout.with?.['fetch-depth']).toBe(0);
    expect(checkout.with?.['persist-credentials']).toBe(false);
  });

  it('every checkout in the workflow avoids persisting the token', () => {
    for (const job of Object.values(wf.jobs)) {
      for (const s of job.steps.filter((x) => x.uses?.startsWith('actions/checkout@'))) {
        expect(s.with?.['persist-credentials']).toBe(false);
      }
    }
  });
});

describe('dependabot configuration (CI-03)', () => {
  interface Update {
    'package-ecosystem': string;
    directory?: string;
    directories?: string[];
    schedule: { interval: string };
    'open-pull-requests-limit'?: number;
    'rebase-strategy'?: string;
    groups?: Record<string, unknown>;
    ignore?: { 'dependency-name': string; 'update-types'?: string[]; versions?: string[] }[];
  }
  const cfg = parse(readFileSync(resolve(WF_DIR, '../dependabot.yml'), 'utf8')) as { version: number; updates: Update[] };
  const dirs = (u: Update) => u.directories ?? [u.directory!];
  const by = (eco: string) => cfg.updates.find((u) => u['package-ecosystem'] === eco)!;

  it('is version 2 and covers npm, github-actions, docker and docker-compose', () => {
    expect(cfg.version).toBe(2);
    expect(cfg.updates.map((u) => u['package-ecosystem']).sort()).toEqual(['docker', 'docker-compose', 'github-actions', 'npm']);
  });

  it('npm covers the root lockfile and tests/ only (no per-workspace duplicate PRs)', () => {
    // frontend/ and backend/ are workspaces of the root package-lock.json: listing them
    // again opens one PR per directory for the same dependency.
    expect(dirs(by('npm')).sort()).toEqual(['/', '/tests']);
    expect(existsSync(join(resolve(WF_DIR, '../..'), 'tests/package-lock.json'))).toBe(true);
  });

  it('npm ignores semver-major bumps (security PRs are unaffected) and still groups minor/patch', () => {
    const u = by('npm');
    expect(u.ignore).toContainEqual({ 'dependency-name': '*', 'update-types': ['version-update:semver-major'] });
    expect(u.groups).toEqual({ 'npm-minor-patch': { 'update-types': ['minor', 'patch'] } });
  });

  it('npm holds @playwright/test below 1.61 until idp-passkey-last passes on a newer version', () => {
    // Measured on the CI host: 1.64.1 fails that spec every time, 1.60.0 passes. Remove this rule (and the
    // docs note) together with the fix, not before.
    expect(by('npm').ignore).toContainEqual({ 'dependency-name': '@playwright/test', versions: ['>= 1.61.0'] });
  });

  it.each(['docker', 'docker-compose'])('%s never proposes a Keycloak or Postgres major', (eco) => {
    const ignored = (by(eco).ignore ?? []).filter((i) => i['update-types']?.includes('version-update:semver-major'));
    for (const image of ['keycloak', 'postgres']) {
      expect(ignored.some((i) => i['dependency-name'].includes(image)), `${eco} ${image}`).toBe(true);
    }
  });

  it('docker-compose watches every directory that holds a compose file', () => {
    expect(dirs(by('docker-compose'))).toEqual(
      expect.arrayContaining(['/keycloak', '/deploy/selfhost', '/deploy/selfhost/tests']),
    );
  });

  it('github-actions watches the workflows; docker watches both Keycloak images', () => {
    expect(dirs(by('github-actions'))).toEqual(['/']);
    expect(dirs(by('docker'))).toEqual(expect.arrayContaining(['/keycloak', '/deploy/selfhost/keycloak']));
  });

  it.each(['npm', 'github-actions', 'docker', 'docker-compose'])('%s is monthly, grouped, never re-based and has a small PR cap', (eco) => {
    const u = by(eco);
    // Cost: every update PR (and every automatic re-base of an open one) runs the whole CI (about 47 minutes
    // of the private repository's Actions allowance). Security updates are not tied to this schedule.
    expect(u.schedule.interval).toBe('monthly');
    expect(u['rebase-strategy']).toBe('disabled');
    expect(Object.keys(u.groups ?? {}).length).toBeGreaterThan(0);
    expect(u['open-pull-requests-limit']).toBeGreaterThan(0);
    expect(u['open-pull-requests-limit']).toBeLessThanOrEqual(5);
  });

  it('every configured directory exists in the repository', () => {
    for (const u of cfg.updates) for (const d of dirs(u)) expect(existsSync(join(resolve(WF_DIR, '../..'), d)), d).toBe(true);
  });

  it('nothing merges automatically: no auto-merge workflow or dependabot-triggered job', () => {
    const all = ALL.map((f) => readFileSync(join(WF_DIR, f), 'utf8')).join('\n');
    expect(all).not.toMatch(/dependabot\/fetch-metadata|gh pr merge|--auto|enable-auto-merge|enablePullRequestAutoMerge/);
  });
});

describe('deploy-frontend: demo-only CSP opt-out (N6)', () => {
  it('sets CSP_ALLOW_MISSING_ORIGINS only when both origin secrets are empty', () => {
    const build = load('deploy-frontend.yml').jobs['build']!.steps.find(
      (s) => s.run === 'npm run build --workspace=frontend',
    )!;
    expect(build.env?.['CSP_ALLOW_MISSING_ORIGINS']).toBe(
      "${{ secrets.VITE_API_URL == '' && secrets.VITE_KEYCLOAK_URL == '' }}",
    );
  });

  it.each(['ci.yml', 'security.yml'])('%s builds with both origins set and no opt-out', (file) => {
    const steps = Object.values(load(file).jobs).flatMap((j) => j.steps);
    const builds = steps.filter((s) => /npm run build(:frontend| --workspace=frontend)/.test(s.run ?? ''));
    expect(builds.length).toBeGreaterThan(0);
    for (const b of builds) {
      // Absolute origins, or the root-relative same-origin pair of the selfhost build (HOST-FE-01).
      expect(b.env?.['VITE_API_URL']).toMatch(/^(https?:\/\/|\/api$)/);
      expect(b.env?.['VITE_KEYCLOAK_URL']).toMatch(/^(https?:\/\/|\/auth$)/);
      expect(b.env?.['CSP_ALLOW_MISSING_ORIGINS']).toBeUndefined();
    }
  });
});

describe('least-privilege permissions (N2)', () => {
  it.each(ALL)('%s declares top-level permissions', (file) => {
    expect(load(file).permissions).toBeDefined();
  });

  it.each(['ci.yml', 'security.yml', 'deploy-backend.yml', 'keycloak-flow.yml'])('%s only reads contents', (file) => {
    expect(load(file).permissions).toEqual({ contents: 'read' });
  });

  it('deploy-frontend: workflow default is read-only; only the deploy job writes Pages/OIDC (CI-01)', () => {
    const wf = load('deploy-frontend.yml');
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(wf.jobs['build']!.permissions).toEqual({ contents: 'read' });
    expect(wf.jobs['deploy']!.permissions).toEqual({ pages: 'write', 'id-token': 'write' });
    for (const [name, job] of Object.entries(wf.jobs)) {
      if (name !== 'deploy') expect(JSON.stringify(job.permissions ?? {}), name).not.toMatch(/write/);
    }
  });
});

describe('pinned actions and tools (N2)', () => {
  const uses = ALL.flatMap((file) =>
    Object.values(load(file).jobs).flatMap((j) => j.steps.filter((s) => s.uses).map((s) => [file, s.uses!] as const)),
  );

  it('finds action references', () => {
    expect(uses.length).toBeGreaterThan(10);
  });

  it.each(uses)('%s: %s is pinned to a full commit SHA', (_file, ref) => {
    expect(ref).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  const security = load('security.yml');
  const runs = Object.values(security.jobs).flatMap((j) => j.steps);

  it('gitleaks download is verified with sha256sum before extraction', () => {
    const step = runs.find((s) => s.name === 'Install gitleaks')!;
    expect(step.env?.['GITLEAKS_SHA256']).toMatch(/^[0-9a-f]{64}$/);
    const lines = step.run!.trim().split('\n');
    const verify = lines.findIndex((l) => l.includes('sha256sum -c'));
    const extract = lines.findIndex((l) => l.includes('tar x'));
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(extract).toBeGreaterThan(verify);
    expect(step.run).not.toMatch(/\|\s*tar/);
  });

  it('npm/npx tools carry exact versions', () => {
    const all = runs.map((s) => s.run ?? '').join('\n');
    expect(all).toMatch(/axe-core@\d+\.\d+\.\d+\b/);
    expect(all).toMatch(/wait-on@\d+\.\d+\.\d+\b/);
    for (const m of all.matchAll(/npx --yes (\S+)/g)) expect(m[1]).toMatch(/@\d+\.\d+\.\d+$/);
  });
});

describe('deploy-backend: migrate before deploy, gated on configuration (M1)', () => {
  const wf = load('deploy-backend.yml');
  const job = wf.jobs['deploy']!;
  const steps = job.steps;
  const idx = (pred: (s: Step) => boolean) => steps.findIndex(pred);

  const configIdx = idx((s) => s.id === 'config');
  const preflightIdx = idx((s) => (s.run ?? '').includes('db:preflight'));
  const migrateIdx = idx((s) => (s.run ?? '').includes('db:migrate'));
  const deployIdx = idx((s) => /npm run deploy|wrangler deploy/.test(s.run ?? ''));

  it('runs config check -> preflight -> db:migrate -> deploy, in that order', () => {
    expect(configIdx).toBe(0);
    expect(preflightIdx).toBeGreaterThan(configIdx);
    expect(migrateIdx).toBeGreaterThan(preflightIdx);
    expect(deployIdx).toBeGreaterThan(migrateIdx);
  });

  it('uses the repo scripts, not drizzle-kit push', () => {
    expect(steps[migrateIdx]!.run).toBe('npm run db:migrate --workspace=backend');
    expect(steps[preflightIdx]!.run).toBe('npm run db:preflight --workspace=backend');
    expect(JSON.stringify(wf)).not.toMatch(/drizzle-kit push|db:push/);
  });

  it('preflight and migrate read DATABASE_URL from the MIGRATION_DATABASE_URL secret', () => {
    for (const i of [preflightIdx, migrateIdx]) {
      expect(steps[i]!.env).toEqual({ DATABASE_URL: '${{ secrets.MIGRATION_DATABASE_URL }}' });
    }
  });

  it('every step after the config check only runs when deploy is configured', () => {
    for (const s of steps.slice(configIdx + 1)) {
      expect(s.if, s.name ?? s.uses).toBe("steps.config.outputs.deploy == 'true'");
    }
  });

  it('nothing uses continue-on-error (a failed migration must stop the deploy)', () => {
    expect(JSON.stringify(job)).not.toContain('continue-on-error');
  });

  it('job env exposes only booleans about the secrets, never their values', () => {
    expect(job.env).toEqual({
      HAS_CLOUDFLARE_TOKEN: "${{ secrets.CLOUDFLARE_API_TOKEN != '' }}",
      HAS_MIGRATION_DATABASE_URL: "${{ secrets.MIGRATION_DATABASE_URL != '' }}",
    });
  });

  describe('config gate script', () => {
    const script = steps[configIdx]!.run!;

    function runGate(env: Record<string, string>) {
      const dir = mkdtempSync(join(tmpdir(), 'gate-'));
      const out = join(dir, 'out');
      try {
        const r = spawnSync('bash', ['-e', '-c', script], {
          env: { PATH: process.env['PATH'] ?? '', GITHUB_OUTPUT: out, ...env },
          encoding: 'utf8',
        });
        let output = '';
        try {
          output = readFileSync(out, 'utf8');
        } catch {
          /* no output written */
        }
        return { code: r.status, stdout: r.stdout, output };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('no Cloudflare token (demo only): exits 0 with a notice and deploy=false', () => {
      for (const mig of ['true', 'false']) {
        const r = runGate({ HAS_CLOUDFLARE_TOKEN: 'false', HAS_MIGRATION_DATABASE_URL: mig });
        expect(r.code).toBe(0);
        expect(r.output.trim()).toBe('deploy=false');
        expect(r.stdout).toMatch(/^::notice /m);
      }
    });

    it('Cloudflare token but no migration secret: FAILS with an error annotation', () => {
      const r = runGate({ HAS_CLOUDFLARE_TOKEN: 'true', HAS_MIGRATION_DATABASE_URL: 'false' });
      expect(r.code).toBe(1);
      expect(r.output).not.toContain('deploy=true');
      expect(r.stdout).toMatch(/^::error .*MIGRATION_DATABASE_URL/m);
    });

    it('both configured: deploy=true', () => {
      const r = runGate({ HAS_CLOUDFLARE_TOKEN: 'true', HAS_MIGRATION_DATABASE_URL: 'true' });
      expect(r.code).toBe(0);
      expect(r.output.trim()).toBe('deploy=true');
    });

    it('unset variables behave like missing secrets (fail closed when deploy is configured)', () => {
      expect(runGate({}).output.trim()).toBe('deploy=false');
      expect(runGate({ HAS_CLOUDFLARE_TOKEN: 'true' }).code).toBe(1);
    });
  });
});

describe('keycloak-flow: KC-01 regression tests against a real Keycloak (S3)', () => {
  const raw = readFileSync(join(WF_DIR, 'keycloak-flow.yml'), 'utf8');
  const wf = load('keycloak-flow.yml');
  const job = wf.jobs['idp-flow']!;
  const steps = job?.steps ?? [];
  const idx = (pred: (s: Step) => boolean) => steps.findIndex(pred);
  const script = readFileSync(resolve(__dirname, '../../scripts/ci/keycloak-flow.sh'), 'utf8');

  it('has the idp-flow job on a time-bounded ubuntu runner', () => {
    expect(job).toBeDefined();
    expect(job['runs-on']).toBe(RUNS_ON);
    expect(job['timeout-minutes']).toBeGreaterThan(0);
    // 30 minutes of work plus up to 20 waiting for the shared-ports lock (scripts/ci/port-lock.sh).
    expect(job['timeout-minutes']).toBeLessThanOrEqual(50);
  });

  it('runs on pull requests and pushes to main', () => {
    expect(wf.on).toMatchObject({
      pull_request: { branches: ['main'] },
      push: { branches: expect.arrayContaining(['main']) },
    });
  });

  it('is informational: deploys follow only "CI", and this workflow is not "CI"', () => {
    expect(wf.name).toBe('Keycloak flow');
    for (const file of DEPLOYS) {
      expect((load(file).on['workflow_run'] as { workflows: string[] }).workflows).toEqual(['CI']);
    }
  });

  it('needs no repository secrets and never enables shell tracing', () => {
    expect(raw).not.toMatch(/secrets\./);
    expect(raw + script).not.toMatch(/set -[a-z]*x\b|xtrace/);
  });

  it('checks out without persisting the token', () => {
    const checkout = steps.find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['persist-credentials']).toBe(false);
  });

  it('installs a pinned Terraform 1.9.x, checksum-verified before unzip', () => {
    const step = steps.find((s) => s.name === 'Install Terraform')!;
    expect(String(step.env?.['TF_VERSION'])).toMatch(/^1\.9\.\d+$/);
    expect(step.env?.['TF_SHA256']).toMatch(/^[0-9a-f]{64}$/);
    const lines = step.run!.trim().split('\n');
    const verify = lines.findIndex((l) => l.includes('sha256sum -c'));
    const extract = lines.findIndex((l) => l.includes('unzip'));
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(extract).toBeGreaterThan(verify);
    expect(step.run).not.toMatch(/\|\s*(unzip|sh|bash)\b/);
  });

  it('starts Keycloak 26.8.1, applies the realm, then runs both specs on chromium and firefox', () => {
    const start = idx((s) => s.run === 'scripts/ci/keycloak-flow.sh start');
    const apply = idx((s) => s.run === 'scripts/ci/keycloak-flow.sh apply');
    const pw = idx((s) => (s.run ?? '').includes('npx playwright test'));
    expect(start).toBeGreaterThan(0);
    expect(apply).toBeGreaterThan(start);
    expect(pw).toBeGreaterThan(apply);
    const run = steps[pw]!.run!;
    for (const part of ['e2e/idp-flow.spec.ts', 'e2e/idp-config.spec.ts', 'e2e/idp-hardening.spec.ts', 'e2e/idp-registration.spec.ts', 'e2e/idp-reauth.spec.ts', 'e2e/idp-passkey-last.spec.ts', 'e2e/registration-verify-edge.spec.ts', 'e2e/idp-security-notices.spec.ts', 'e2e/idp-i18n.spec.ts', 'e2e/idp-session-hardening.spec.ts', '--project=chromium', '--project=firefox']) {
      expect(run).toContain(part);
    }
    // A missing Keycloak or credential must fail the job, not mark the tests fixme.
    expect(steps[pw]!.env?.['CI_KEYCLOAK']).toBe('1');
    // Tag, then optionally the digest pin-image-digests.sh --write adds (OPS-03).
    expect(script).toMatch(/KC_IMAGE="quay\.io\/keycloak\/keycloak:26\.8\.1(@sha256:[0-9a-f]{64})?"/);
  });

  it('restarts the backend after the first spec group, so the e-mail request limits of the later groups start clean', () => {
    const first = idx((s) => (s.run ?? '').includes('npx playwright test') && (s.run ?? '').includes('registration-verify-edge.spec.ts'));
    const restart = idx((s) => s.run === 'scripts/ci/registration-stack.sh restart-backend');
    const integration = idx((s) => (s.run ?? '').includes('registration-integration.spec.ts'));
    expect(first).toBeGreaterThan(0);
    expect(restart).toBe(first + 1);
    expect(integration).toBeGreaterThan(restart);
    const stack = readFileSync(resolve(__dirname, '../../scripts/ci/registration-stack.sh'), 'utf8');
    expect(stack).toContain('restart-backend) cmd_restart_backend');
    expect(stack).toContain("printf 'POSTGRES_URL=%s");
  });

  it('runs the registration flow end to end: stack after the realm, backend specs required (CI_BACKEND=1), stack stopped before Keycloak', () => {
    const apply = idx((s) => s.run === 'scripts/ci/keycloak-flow.sh apply');
    const stack = idx((s) => s.run === 'scripts/ci/registration-stack.sh start');
    const stop = idx((s) => s.run === 'scripts/ci/registration-stack.sh stop');
    const kcStop = idx((s) => s.run === 'scripts/ci/keycloak-flow.sh stop');
    const specs = steps.filter((s) => (s.run ?? '').includes('npx playwright test'));
    expect(stack).toBeGreaterThan(apply);
    expect(specs).toHaveLength(5);
    for (const s of specs) {
      expect(idx((x) => x === s)).toBeGreaterThan(stack);
      // Missing backend/frontend must fail the job, not mark the tests fixme.
      expect(s.env?.['CI_BACKEND']).toBe('1');
      expect(s.run).toContain('--workers=1');
    }
    // The spec that burns the per-IP recovery limit runs after the ones that need it.
    const integration = specs.find((s) => s.run!.includes('registration-integration.spec.ts'))!;
    expect(integration.env?.['E2E_RATE_LIMIT']).toBe('1');
    // The real-stack journeys need no recovery limit of their own and run after the integration spec.
    const journeys = specs.find((s) => s.run!.includes('real-stack-journeys.spec.ts'))!;
    expect(specs.indexOf(journeys)).toBe(specs.length - 3);
    expect(specs.indexOf(integration)).toBe(specs.length - 4);
    // The real-stack session, account and trip specs ride in the journeys step (one worker: they change realm
    // settings), after a restart that gives them a clean per-IP budget (docs/design/REAL-STACK-COVERAGE.md).
    for (const spec of ['real-stack-sessions.spec.ts', 'real-stack-account.spec.ts', 'real-stack-trips.spec.ts', 'real-stack-collab.spec.ts']) {
      expect(journeys.run).toContain(`e2e/${spec}`);
    }
    const journeysStep = idx((x) => x === journeys);
    const resetBefore = idx((x) => x.run === 'scripts/ci/registration-stack.sh restart-backend' && steps.indexOf(x) > idx((y) => y === integration));
    expect(resetBefore).toBeGreaterThan(-1);
    expect(resetBefore).toBeLessThan(journeysStep);
    // ... and again before the contract specs, whose 429 test needs the trip-creation budget of a fresh backend.
    const resetAfter = idx((x) => x.run === 'scripts/ci/registration-stack.sh restart-backend' && steps.indexOf(x) > journeysStep);
    expect(resetAfter).toBeGreaterThan(journeysStep);
    expect(resetAfter).toBeLessThan(idx((x) => (x.run ?? '').includes('contract-api.spec.ts')));
    expect(raw).toContain('BEGIN real-stack coverage block');
    expect(raw).toContain('END real-stack coverage block');
    // The contract specs come last: their 429 test burns the trip-creation limit of the backend's IP.
    const contracts = specs.find((s) => s.run!.includes('contract-api.spec.ts'))!;
    expect(specs.indexOf(contracts)).toBe(specs.length - 2);
    for (const spec of ['contract-idp.spec.ts', 'contract-theme-snapshots.spec.ts', 'contract-openmeteo.spec.ts']) {
      expect(contracts.run).toContain(spec);
    }
    // The client policy (KC-POL-01) is applied after everything else: it refuses authorization requests without PKCE, state or
    // nonce, which several specs build by hand. Only its own two specs run under it.
    const policy = specs[specs.length - 1]!;
    expect(policy.run).toContain('scripts/ci/keycloak-flow.sh policy');
    expect(policy.run).toContain('e2e/idp-client-policy.spec.ts');
    expect(policy.run).toContain('e2e/idp-spa-token.spec.ts');
    expect(contracts.run).not.toContain('idp-client-policy');
    // The stack reads the Keycloak work dir, so it must stop first.
    expect(steps[stop]!.if).toBe('always()');
    expect(stop).toBeGreaterThan(-1);
    expect(stop).toBeLessThan(kcStop);
  });

  describe('scripts/ci/registration-stack.sh', () => {
    const stack = readFileSync(resolve(__dirname, '../../scripts/ci/registration-stack.sh'), 'utf8');

    it('turns the verification gate on explicitly and sends mail to the Mailpit sink only', () => {
      expect(stack).toContain('REQUIRE_VERIFIED_EMAIL=true');
      expect(stack).toContain('SMTP_HOST=127.0.0.1');
      expect(stack).toContain('KEYCLOAK_RECOVERY_CLIENT_ID=travelmap-recovery');
    });

    it('generates its secrets, keeps them in mode-600 files and out of argv', () => {
      expect(stack).toMatch(/umask 077/);
      expect(stack).toMatch(/openssl rand/);
      expect(stack).toMatch(/--env-file "\$KC_WORK\/pg\.env"/);
      expect(stack).not.toMatch(/set -[a-z]*x\b|xtrace/);
    });

    it('serves the frontend on the redirect URI port registered in the realm', () => {
      expect(stack).toContain('--port 5173 --strictPort');
    });
  });

  it('pulls images with retries and caches them: cache before the start steps, no implicit pull in docker run', () => {
    const cache = idx((s) => s.uses?.startsWith('actions/cache@') ?? false);
    const kcStart = idx((s) => s.run === 'scripts/ci/keycloak-flow.sh start');
    const stackStart = idx((s) => s.run === 'scripts/ci/registration-stack.sh start');
    expect(cache).toBeGreaterThan(-1);
    expect(cache).toBeLessThan(kcStart);
    expect(steps[cache]!.with?.['key']).toContain("hashFiles('scripts/ci/keycloak-flow.sh', 'scripts/ci/registration-stack.sh')");
    for (const i of [kcStart, stackStart]) {
      expect(steps[i]!.env?.['DOCKER_IMAGE_CACHE_DIR']).toBe(steps[cache]!.with?.['path']);
    }
    const stack = readFileSync(resolve(__dirname, '../../scripts/ci/registration-stack.sh'), 'utf8');
    for (const src of [script, stack]) {
      expect(src).toContain('scripts/ci/docker-pull-retry.sh');
      for (const run of src.split('\n').filter((l) => /docker run\b/.test(l) && !l.trim().startsWith('#'))) {
        expect(run).toContain('--pull never');
      }
    }
  });

  it('checks the sign-up throttle (REG-06) through the real Caddy config, with a hash-pinned Caddy, after the realm', () => {
    const apply = idx((s) => s.run === 'scripts/ci/keycloak-flow.sh apply');
    const step = steps.find((s) => (s.run ?? '').includes('deploy/selfhost/tests/signup-throttle.test.sh'));
    expect(step).toBeDefined();
    expect(steps.indexOf(step!)).toBeGreaterThan(apply);
    expect(String(step!.env?.['CADDY_VERSION'])).toMatch(/^2\.\d+\.\d+$/);
    expect(step!.env?.['CADDY_SHA256']).toMatch(/^[0-9a-f]{64}$/);
    const lines = step!.run!.trim().split('\n');
    const verify = lines.findIndex((l) => l.includes('sha256sum -c'));
    expect(verify).toBeGreaterThanOrEqual(0);
    expect(lines.findIndex((l) => l.includes('tar -xzf'))).toBeGreaterThan(verify);
    expect(step!.run).not.toMatch(/\|\s*(tar|sh|bash)\b/);
    // The script drives the production snippets, not a copy of them.
    const sh = readFileSync(resolve(__dirname, '../../deploy/selfhost/tests/signup-throttle.test.sh'), 'utf8');
    expect(sh).toContain('deploy/selfhost/caddy/snippets.caddy');
    expect(sh).toContain('deploy/selfhost/caddy/single-host.Caddyfile');
  });

  it('runs the offline Terraform plan guards before starting Keycloak', () => {
    const guards = idx((s) => (s.run ?? '').includes('terraform -chdir=terraform/keycloak test'));
    const start = idx((s) => s.run === 'scripts/ci/keycloak-flow.sh start');
    expect(guards).toBeGreaterThan(0);
    expect(guards).toBeLessThan(start);
    expect(steps[guards]!.run).toContain('-lockfile=readonly');
    // State and plugins outside the checkout.
    expect(steps[guards]!.env?.['TF_DATA_DIR']).toContain('runner.temp');
  });

  describe('IDP-04: the CI Keycloak listens on loopback only', () => {
    it('starts Keycloak with KC_HTTP_HOST=127.0.0.1 and checks the listeners once it is healthy', () => {
      const run = script.slice(script.indexOf('docker run -d --pull never --name "$KC_CONTAINER"'));
      expect(run.slice(0, run.indexOf('start-dev'))).toContain('-e KC_HTTP_HOST=127.0.0.1');
      expect(script).toContain('healthy) assert_loopback_only;');
    });

    // The function as written in the script, run with a stub `docker exec` that prints a fake /proc/net/tcp.
    const fn = /^assert_loopback_only\(\) \{[\s\S]*?^\}$/m.exec(script)![0];
    const check = (tcp: string) => {
      const harness = `KC_CONTAINER=kc KC_PORT=8080 KC_MGMT_PORT=9000
die() { echo "DIE $*"; exit 1; }
docker() { printf '%s\\n' "$FAKE_TCP"; }
${fn}
assert_loopback_only`;
      return spawnSync('bash', ['-c', harness], { env: { PATH: process.env['PATH'] ?? '', FAKE_TCP: tcp }, encoding: 'utf8' });
    };
    const head = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
    const row = (addr: string, st = '0A') => `   0: ${addr} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  1000        0 1 1`;

    it('passes when 8080 and 9000 listen on 127.0.0.1 and ::1', () => {
      const r = check([head, row('0100007F:1F90'), row('0100007F:2328'), row('00000000000000000000000001000000:1F90')].join('\n'));
      expect(r.status, r.stdout).toBe(0);
    });

    it('fails when the HTTP port listens on 0.0.0.0', () => {
      const r = check([head, row('00000000:1F90'), row('0100007F:2328')].join('\n'));
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('port 8080 beyond loopback');
    });

    it('fails when the management port listens on all IPv6 addresses', () => {
      const r = check([head, row('0100007F:1F90'), row('00000000000000000000000000000000:2328')].join('\n'));
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('port 9000 beyond loopback');
    });

    it('ignores sockets that are not listening and other ports', () => {
      const r = check([head, row('00000000:1F90', '01'), row('00000000:0016')].join('\n'));
      expect(r.status, r.stdout).toBe(0);
    });
  });

  it('starts a pinned Mailpit on loopback only and removes it with Keycloak', () => {
    expect(script).toMatch(/MAILPIT_IMAGE="ghcr\.io\/axllent\/mailpit:v\d+\.\d+(\.\d+)?(@sha256:[0-9a-f]{64})?"/);
    expect(script).toContain('MP_SMTP_BIND_ADDR="127.0.0.1:');
    expect(script).toContain('MP_UI_BIND_ADDR="127.0.0.1:');
    expect(script).toContain('docker rm -f "$KC_CONTAINER" "$MAILPIT_CONTAINER"');
    // The realm sends its mail to that sink, never to a real server.
    expect(script).toMatch(/smtp_host = "127\.0\.0\.1"/);
  });

  it('uploads the Playwright report on failure and always removes Keycloak', () => {
    const upload = steps.find((s) => s.uses?.startsWith('actions/upload-artifact@'));
    expect(upload?.if).toBe('failure()');
    expect(upload?.with?.['path']).toBe('tests/playwright-report/');
    // The last cleanup removes Keycloak; only the release of the shared-ports lock may come after it.
    const last = steps.at(-1);
    expect(last?.run).toBe('scripts/ci/port-lock.sh release');
    expect(last?.if).toBe('always()');
    expect(steps.at(-2)?.run).toBe('scripts/ci/keycloak-flow.sh stop');
    expect(steps.at(-2)?.if).toBe('always()');
  });

  it('copies the module with config/deploy-defaults.json where main.tf reads it (../../config)', () => {
    const main = readFileSync(resolve(__dirname, '../../terraform/keycloak/main.tf'), 'utf8');
    expect(main).toContain('file("${path.module}/../../config/deploy-defaults.json")');
    const mod = script.match(/mod="\$KC_WORK\/tf\/([^"]+)"/)?.[1];
    expect(mod).toBe('terraform/keycloak'); // two levels below $KC_WORK/tf
    expect(script).toMatch(/cp "\$REPO"\/config\/deploy-defaults\.json "\$KC_WORK\/tf\/config\/"/);
  });

  describe('scripts/ci/keycloak-flow.sh keeps generated secrets out of logs and argv', () => {
    it('generates the secrets and writes them under umask 077', () => {
      expect(script).toMatch(/openssl rand/);
      expect(script.match(/umask 077/g)?.length).toBeGreaterThanOrEqual(2);
    });

    it('passes the admin password to docker via --env-file and to curl via a file, never argv', () => {
      expect(script).toContain('--env-file');
      expect(script).not.toMatch(/-e KC_BOOTSTRAP_ADMIN_PASSWORD/);
      expect(script).toContain('password@$KC_WORK/admin-pass');
    });

    it('only prints a secret variable inside ::add-mask:: or into a file', () => {
      const secretVar = /\$\{?(1|admin_pass|e2e_pw|session_pw|worker_secret|recovery_secret|token)\b/;
      const lines = script.split('\n');
      // Lines inside a `{ ... } > "$file"` group are redirected as a whole.
      const inFileGroup = new Set<number>();
      lines.forEach((l, i) => {
        if (l.trim() !== '{') return;
        const end = lines.findIndex((m, j) => j > i && /^\s*\}/.test(m));
        if (end > i && /^\s*\} > "\$/.test(lines[end]!)) for (let k = i + 1; k < end; k++) inFileGroup.add(k);
      });
      const prints = lines
        .map((l, i) => [l, i] as const)
        .filter(([l]) => /^\s*(echo|printf)\b/.test(l) && secretVar.test(l));
      expect(prints.length).toBeGreaterThan(0);
      for (const [line, i] of prints) {
        expect(line.includes('::add-mask::') || /> "\$/.test(line) || inFileGroup.has(i), line).toBe(true);
      }
    });

    it('masks every generated secret on Actions', () => {
      for (const v of ['admin_pass', 'e2e_pw', 'session_pw', 'worker_secret', 'recovery_secret']) {
        expect(script).toContain(`mask "$${v}"`);
      }
    });
  });
});

describe('ci: WebKit e2e job (E2E-03)', () => {
  const job = load('ci.yml').jobs['e2e-webkit'];

  it('installs only WebKit and runs the scoped webkit projects', () => {
    expect(job).toBeDefined();
    const runs = job!.steps.map((s) => s.run ?? '');
    expect(runs).toContain(`npx playwright install ${WITH_DEPS}webkit`);
    expect(runs.some((r) => r.includes('--project=webkit') && r.includes('--project=mobile-webkit'))).toBe(true);
  });

  it('keeps passkey specs out of the WebKit projects (CDP-only authenticator)', () => {
    const cfg = readFileSync(resolve(__dirname, '../../tests/playwright.config.ts'), 'utf8');
    expect(cfg).not.toMatch(/WEBKIT_SPECS = \[[^\]]*passkeys/);
  });
});

describe('ci: test-scripts job', () => {
  const steps = load('ci.yml').jobs['test-scripts']!.steps;
  const idx = (pred: (s: Step) => boolean) => steps.findIndex(pred);

  it('lints and runs the docker pull retry helper tests', () => {
    expect(steps.some((s) => /^shellcheck .*scripts\/ci\/\*\.sh/.test(s.run ?? ''))).toBe(true);
    expect(idx((s) => s.run === 'bash scripts/ci/docker-pull-retry.test.sh')).toBeGreaterThan(-1);
  });

  it('caches the Caddy image for the Caddyfile validation, which pulls through the helper', () => {
    const cache = idx((s) => s.uses?.startsWith('actions/cache@') ?? false);
    const test = idx((s) => s.run === 'bash deploy/selfhost/tests/scripts.test.sh');
    expect(cache).toBeGreaterThan(-1);
    expect(cache).toBeLessThan(test);
    expect(steps[test]!.env?.['DOCKER_IMAGE_CACHE_DIR']).toBe(steps[cache]!.with?.['path']);
    const src = readFileSync(resolve(__dirname, '../../deploy/selfhost/tests/scripts.test.sh'), 'utf8');
    expect(src).toContain('docker-pull-retry.sh');
    expect(src).toContain('docker run --rm --pull never');
  });

  it('lints and tests the local verification kit (only local targets, dry run by default)', () => {
    expect(steps.some((s) => /^shellcheck .*scripts\/verify\/\*\.sh/.test(s.run ?? ''))).toBe(true);
    expect(idx((s) => s.run === 'bash scripts/verify/local-verify.test.sh')).toBeGreaterThan(-1);
    expect(idx((s) => s.run === 'node --test scripts/verify/*.test.mjs')).toBeGreaterThan(-1);
  });
});


// ---------------------------------------------------------------------------
// CI cost: the heavy jobs run only when a change needs them (scripts/ci/changed-paths.sh).
// The private repository's Actions minutes ran out after ~80 runs of ~47 minutes in a week.
// ---------------------------------------------------------------------------
describe('CI cost controls', () => {
  type Job = { needs?: string[] | string; if?: string; steps?: Array<{ run?: string }> };
  const jobs = (file: string) => load(file).jobs as unknown as Record<string, Job>;
  const needsOf = (j: Job) => (Array.isArray(j.needs) ? j.needs : j.needs ? [j.needs] : []);
  const HEAVY: Array<[string, string, 'ui' | 'stack' | 'cross']> = [
    ['ci.yml', 'e2e', 'ui'],
    ['ci.yml', 'e2e-webkit', 'cross'],
    ['ci.yml', 'e2e-mobile', 'cross'],
    ['ci.yml', 'e2e-selfhost', 'ui'],
    ['security.yml', 'accessibility', 'ui'],
    ['keycloak-flow.yml', 'idp-flow', 'stack'],
  ];

  it.each(['ci.yml', 'security.yml', 'keycloak-flow.yml'])('%s has a cheap changes job that calls changed-paths.sh and persists no token', (file) => {
    const c = jobs(file)['changes']!;
    expect(c).toBeTruthy();
    const steps = c.steps as unknown as Array<{ uses?: string; with?: Record<string, unknown>; run?: string }>;
    expect(steps.some((s) => (s.run ?? '').includes('scripts/ci/changed-paths.sh'))).toBe(true);
    const checkout = steps.find((s) => (s.uses ?? '').startsWith('actions/checkout@'))!;
    expect(checkout.with?.['fetch-depth']).toBe(2); // HEAD^1..HEAD is the pull request on the merge commit
    expect(checkout.with?.['persist-credentials']).toBe(false);
  });

  it.each(HEAVY)('%s: %s needs the changes job and only runs when its output says so', (file, job, kind) => {
    const j = jobs(file)[job]!;
    expect(needsOf(j)).toContain('changes');
    expect(j.if).toBe(`needs.changes.outputs.${kind} == 'true'`);
  });

  it('browser suites depend on the type check as before (no regression in ordering)', () => {
    for (const job of ['e2e', 'e2e-webkit', 'e2e-mobile', 'e2e-selfhost']) expect(needsOf(jobs('ci.yml')[job]!)).toContain('typecheck-frontend');
  });

  it.each(['ci.yml', 'security.yml'])('%s: draft pull requests run nothing and the unit jobs still run on push', (file) => {
    const wf = load(file);
    const on = wf.on as unknown as { pull_request: { types: string[] } };
    expect(on.pull_request.types).toEqual(expect.arrayContaining(['opened', 'synchronize', 'reopened', 'ready_for_review']));
    const unit = file === 'ci.yml' ? ['test-scripts', 'typecheck-frontend', 'typecheck-backend', 'test-frontend', 'test-backend', 'build-backend'] : ['gitleaks'];
    for (const name of unit) {
      expect(jobs(file)[name]!.if, name).toContain('!github.event.pull_request.draft');
      expect(jobs(file)[name]!.if, name).toContain("github.event_name != 'pull_request'"); // pushes always run them
    }
  });

  it('a newer commit cancels a superseded pull request run, but a push to main is never cancelled', () => {
    for (const file of ['ci.yml', 'security.yml']) {
      const c = (load(file) as unknown as { concurrency: { group: string; 'cancel-in-progress': string } }).concurrency;
      expect(c['cancel-in-progress']).toBe("${{ github.event_name == 'pull_request' }}");
      expect(c.group).toContain('github.event.pull_request.number');
    }
  });

  it.each(['ci.yml', 'security.yml', 'keycloak-flow.yml'])('%s runs in full once a week on main, and on demand', (file) => {
    const on = load(file).on as unknown as { schedule: Array<{ cron: string }>; workflow_dispatch: unknown };
    expect(on.schedule).toHaveLength(1);
    expect(on.schedule[0]!.cron).toMatch(/^\d+ \d+ \* \* 1$/);
    expect(on).toHaveProperty('workflow_dispatch');
  });

  it('the deploy workflows still follow only pushes to main, never the scheduled run', () => {
    for (const file of ['deploy-frontend.yml', 'deploy-backend.yml']) {
      const raw = readFileSync(join(WF_DIR, file), 'utf8');
      expect(raw).toContain("github.event.workflow_run.event == 'push'");
    }
  });

  it('the test-scripts job runs the changed-paths tests', () => {
    const steps = jobs('ci.yml')['test-scripts']!.steps!;
    expect(steps.some((s) => (s.run ?? '').includes('scripts/ci/changed-paths.test.sh'))).toBe(true);
  });
});

describe('ci: self-hosted frontend (HOST-FE-01)', () => {
  const ci = load('ci.yml');
  const job = ci.jobs['e2e-selfhost'];
  const runs = (job?.steps ?? []).map((s) => s.run ?? '');

  it('builds with base / and root-relative API and Keycloak, no CSP opt-out', () => {
    expect(job).toBeDefined();
    const build = job!.steps.find((s) => s.run === 'npm run build:frontend')!;
    expect(build.env?.['VITE_BASE']).toBe('/');
    expect(build.env?.['VITE_API_URL']).toBe('/api');
    expect(build.env?.['VITE_KEYCLOAK_URL']).toBe('/auth');
    expect(build.env?.['CSP_ALLOW_MISSING_ORIGINS']).toBeUndefined();
  });

  it('serves the build through the real Caddy config on its own port before the specs run', () => {
    const serve = runs.findIndex((r) => r.includes('scripts/ci/serve-selfhost-dist.sh frontend/dist 5198'));
    const specs = runs.findIndex((r) => r.startsWith('npx playwright test'));
    expect(serve).toBeGreaterThan(-1);
    expect(specs).toBeGreaterThan(serve);
  });

  it('runs the routing, auth and PWA specs against that origin', () => {
    const step = job!.steps.find((s) => (s.run ?? '').startsWith('npx playwright test'))!;
    for (const spec of ['csp.spec.ts', 'auth.spec.ts', 'auth-return-to.spec.ts', 'pwa.spec.ts', 'qa-sw.spec.ts']) {
      expect(step.run).toContain(`e2e/${spec}`);
    }
    expect(step.env?.['E2E_BASE_URL']).toBe('http://localhost:5198/');
    expect(step.env?.['E2E_BASE_PATH']).toBe('/');
    expect(step.env?.['PW_NO_WEBSERVER']).toBe('1');
  });

  it('downloads Caddy from the official release against a pinned hash (both jobs that need it)', () => {
    const prodCaddyMinor = /library\/caddy:(\d+\.\d+)-alpine/.exec(
      readFileSync(resolve(WF_DIR, '../../deploy/selfhost/docker-compose.prod.yml'), 'utf8'),
    )![1]!;
    for (const name of ['e2e-selfhost', 'test-scripts']) {
      const install = ci.jobs[name]!.steps.find((s) => s.name === 'Install Caddy');
      expect(install, name).toBeDefined();
      expect(install!.run).toContain('sha256sum -c -');
      expect(install!.run).toContain('github.com/caddyserver/caddy/releases/download/');
      expect(install!.env?.['CADDY_SHA256']).toMatch(/^[0-9a-f]{64}$/);
      // The tests run the same Caddy minor as the production proxy image (docker-compose.prod.yml).
      expect(install!.env?.['CADDY_VERSION'], name).toMatch(new RegExp(`^${prodCaddyMinor.replace('.', '\\.')}\\.\\d+$`));
    }
  });

  it('test-scripts runs the real-Caddy static tests and requires the binary', () => {
    const step = ci.jobs['test-scripts']!.steps.find((s) => s.run === 'bash deploy/selfhost/tests/frontend-static.test.sh');
    expect(step).toBeDefined();
    expect(step!.env?.['REQUIRE_CADDY']).toBe('1');
    expect(step!.env?.['CADDY_BIN']).toBeTruthy();
  });

  it('is part of the shellchecked scripts (serve script under scripts/ci, tests under deploy/selfhost/tests)', () => {
    const steps = ci.jobs['test-scripts']!.steps;
    expect(steps.some((s) => /^shellcheck .*scripts\/ci\/\*\.sh/.test(s.run ?? ''))).toBe(true);
    expect(steps.some((s) => /^shellcheck -x deploy\/selfhost\/scripts\/\*\.sh .*deploy\/selfhost\/tests\/\*\.sh/.test(s.run ?? ''))).toBe(true);
  });
});
