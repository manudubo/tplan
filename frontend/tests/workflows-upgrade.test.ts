// @vitest-environment node
// Roadmap ficha 01 (upgrade of Node and Postgres) and 07 (PostGIS): the version pins of CI and production agree, and
// the compatibility jobs run what the ficha says. Parses the real YAML, like workflows.test.ts.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import { parse } from 'yaml';

const ROOT = resolve(__dirname, '../..');
const WF_DIR = join(ROOT, '.github/workflows');

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}
interface Job {
  'runs-on'?: string;
  if?: string;
  'timeout-minutes'?: number;
  services?: Record<string, { image: string; env?: Record<string, string> }>;
  env?: Record<string, string>;
  steps: Step[];
}
interface Workflow {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<string, Job>;
}

const load = (name: string) => parse(readFileSync(join(WF_DIR, name), 'utf8')) as Workflow;
const text = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const digestOf = (ref: string) => /@(sha256:[0-9a-f]{64})/.exec(ref)?.[1];

/** Default of `${POSTGRES_IMAGE:-...}` in the production compose file. */
function prodPostgresDefault(): string {
  const m = /image: \$\{POSTGRES_IMAGE:-([^}]+)\}/.exec(text('deploy/selfhost/docker-compose.prod.yml'));
  expect(m, 'POSTGRES_IMAGE default in docker-compose.prod.yml').toBeTruthy();
  return m![1]!;
}

describe('CI Postgres follows the production pin (ficha 01)', () => {
  const job = load('ci.yml').jobs['test-backend']!;
  const image = job.services!['postgres']!.image;

  it('test-backend runs the exact image production runs: same digest as the POSTGRES_IMAGE default', () => {
    expect(digestOf(image)).toBeTruthy();
    expect(digestOf(image)).toBe(digestOf(prodPostgresDefault()));
  });

  it('pulls the official image through the ECR mirror, like production', () => {
    expect(image).toMatch(/^public\.ecr\.aws\/docker\/library\/postgres:16\.\d+-alpine@sha256:/);
  });

  it('pg_dump for the schema comparison runs inside the service container (no runner client to keep in step)', () => {
    const step = job.steps.find((s) => s.run === 'npm run test --workspace=backend')!;
    expect(step.env?.['PG_DUMP']).toBe('${{ github.workspace }}/scripts/ci/pg-dump-service.sh');
    expect(step.env?.['PG_SERVICE_CONTAINER']).toBe('${{ job.services.postgres.id }}');
    // The job context is not available in a job's env: only a step can read the container id.
    expect(job.env?.['PG_SERVICE_CONTAINER']).toBeUndefined();
  });

  it('test-scripts runs the wrapper tests', () => {
    const steps = load('ci.yml').jobs['test-scripts']!.steps;
    expect(steps.some((s) => s.run === 'bash scripts/ci/pg-dump-service.test.sh')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Node: one major everywhere (.nvmrc, engines, CI, Dockerfiles), Node 24 tried in a job of its own
// ---------------------------------------------------------------------------
const major = (spec: string) => Number(/(\d+)/.exec(spec.replace(/^[^\d]*/, ''))?.[1] ?? 0);
const compat = load('upgrade-compat.yml');
const COMPAT_NODE = 24;

function setupNodeSpecs(file: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [name, job] of Object.entries(load(file).jobs)) {
    for (const s of job.steps ?? []) {
      if (/^actions\/setup-node@/.test(s.uses ?? '')) out.push([`${file}:${name}`, String(s.with?.['node-version'] ?? '')]);
    }
  }
  return out;
}

describe('Node version pins agree (ficha 01)', () => {
  const nvmrc = text('.nvmrc').trim();
  const current = major(nvmrc);
  const engines = (JSON.parse(text('frontend/package.json')) as { engines: { node: string } }).engines.node;

  it('.nvmrc names one major that engines allows', () => {
    expect(nvmrc).toMatch(/^\d+$/);
    expect(engines.split('||').map((r) => major(r.trim()))).toContain(current);
  });

  it('both Dockerfiles default to that major', () => {
    for (const f of ['deploy/selfhost/backend/Dockerfile', 'deploy/selfhost/frontend/Dockerfile']) {
      const m = /^ARG NODE_IMAGE=\S*\/node:(\d+)-alpine@sha256:[0-9a-f]{64}$/m.exec(text(f));
      expect(m, f).toBeTruthy();
      expect(Number(m![1]), f).toBe(current);
    }
  });

  it('every setup-node step outside the compatibility workflow uses that major', () => {
    const files = ['agent-deps-update.yml', 'agent-pr-review.yml', 'ci.yml', 'deploy-backend.yml', 'deploy-frontend.yml', 'keycloak-flow.yml',
      'qa-continuous-audit.yml', 'security.yml', 'ux-review.yml', 'visual-baselines.yml'];
    const specs = files.flatMap(setupNodeSpecs);
    expect(specs.length).toBeGreaterThan(8);
    for (const [where, spec] of specs) expect(major(spec), `${where} '${spec}'`).toBe(current);
  });

  it('the compose files pass NODE_IMAGE to every Node build, with no value: unset keeps the Dockerfile default', () => {
    const prod = parse(text('deploy/selfhost/docker-compose.prod.yml')) as { services: Record<string, { build?: { dockerfile: string; args?: Record<string, unknown> } }> };
    const fe = parse(text('deploy/selfhost/docker-compose.frontend.yml')) as typeof prod;
    const builds = [...Object.entries(prod.services), ...Object.entries(fe.services)].filter(([, s]) => /backend|frontend/.test(s.build?.dockerfile ?? ''));
    expect(builds.map(([n]) => n).sort()).toEqual(['backend', 'migrate', 'proxy']);
    for (const [name, s] of builds) {
      expect(s.build!.args, name).toHaveProperty('NODE_IMAGE');
      expect(s.build!.args!['NODE_IMAGE'], name).toBeNull();
    }
  });

  it('.env.example names the pinned image of the compatibility major as the one-line switch', () => {
    const line = text('deploy/selfhost/.env.example').split('\n').find((l) => /^# NODE_IMAGE=/.test(l));
    expect(line).toMatch(new RegExp(`^# NODE_IMAGE=public\\.ecr\\.aws/docker/library/node:${COMPAT_NODE}-alpine@sha256:[0-9a-f]{64}$`));
  });
});

describe('upgrade-compat.yml: Node 24 suites (ficha 01, first experiment)', () => {
  it('runs on pull requests that touch a version, weekly and on demand, and only reads the repository', () => {
    const on = compat.on as {
      pull_request: { paths: string[] };
      push: { branches: string[]; paths: string[] };
      schedule: Array<{ cron: string }>;
      workflow_dispatch: unknown;
    };
    for (const p of ['.nvmrc', 'package-lock.json', 'deploy/selfhost/backend/Dockerfile', 'deploy/selfhost/docker-compose.prod.yml', 'backend/src/db/migrations/**']) {
      expect(on.pull_request.paths).toContain(p);
    }
    // The same paths on main, so the runbooks' "green on main" has a run to look at.
    expect(on.push.branches).toEqual(['main']);
    expect(on.push.paths).toEqual(on.pull_request.paths);
    expect(on.schedule).toHaveLength(1);
    expect(on).toHaveProperty('workflow_dispatch');
    expect(compat.permissions).toEqual({ contents: 'read' });
  });

  it('is never what a deploy follows: the deploy workflows name only "CI"', () => {
    expect(text('.github/workflows/upgrade-compat.yml')).toMatch(/^name: Upgrade compatibility$/m);
    for (const f of ['deploy-frontend.yml', 'deploy-backend.yml', 'release-images.yml']) {
      expect(text(`.github/workflows/${f}`)).not.toContain('Upgrade compatibility');
    }
  });

  it('every job is GitHub-hosted, time-bounded and skips drafts', () => {
    for (const [name, job] of Object.entries(compat.jobs)) {
      expect(job['runs-on'], name).toBe('ubuntu-24.04');
      expect(job['timeout-minutes'], name).toBeLessThanOrEqual(30);
      expect(job.if, name).toContain('!github.event.pull_request.draft');
    }
  });

  it.each([
    ['node24-frontend', ['npm ci --ignore-scripts --workspace=frontend', 'npm run typecheck --workspace=frontend', 'npm run test:run --workspace=frontend']],
    ['node24-backend', ['npm ci --ignore-scripts --workspace=backend', 'npx tsc --noEmit', 'npm run test --workspace=backend']],
  ])('%s runs the same commands as ci.yml, on Node 24', (name, runs) => {
    const job = compat.jobs[name as string]!;
    const setup = job.steps.find((s) => /^actions\/setup-node@/.test(s.uses ?? ''))!;
    expect(major(String(setup.with?.['node-version']))).toBe(COMPAT_NODE);
    const have = job.steps.map((s) => s.run ?? '');
    for (const r of runs as string[]) expect(have, r).toContain(r);
  });

  it('node24-backend uses the CI Postgres image and pg_dump inside it', () => {
    const job = compat.jobs['node24-backend']!;
    expect(job.services!['postgres']!.image).toBe(load('ci.yml').jobs['test-backend']!.services!['postgres']!.image);
    const step = job.steps.find((s) => s.run === 'npm run test --workspace=backend')!;
    expect(step.env?.['PG_SERVICE_CONTAINER']).toBe('${{ job.services.postgres.id }}');
  });
});

describe('upgrade-compat.yml: Postgres 18 with PostGIS (fichas 01 and 07)', () => {
  const job = compat.jobs['postgres18-backend']!;
  const image = job.services!['postgres']!.image;

  it('runs the PostGIS image of the target major, pinned by digest', () => {
    expect(image).toMatch(/^docker\.io\/postgis\/postgis:18-\d+\.\d+-alpine@sha256:[0-9a-f]{64}$/);
  });

  it('on the current Node major, with the PostGIS tests required and pg_dump inside the service', () => {
    const setup = job.steps.find((s) => /^actions\/setup-node@/.test(s.uses ?? ''))!;
    expect(major(String(setup.with?.['node-version']))).toBe(major(text('.nvmrc').trim()));
    expect(job.env?.['REQUIRE_POSTGIS']).toBe('1');
    const step = job.steps.find((s) => s.run === 'npm run test --workspace=backend')!;
    expect(step.env?.['PG_DUMP']).toBe('${{ github.workspace }}/scripts/ci/pg-dump-service.sh');
    expect(step.env?.['PG_SERVICE_CONTAINER']).toBe('${{ job.services.postgres.id }}');
  });

  it('runs the whole backend suite (upgrade-path.test.ts included), not a subset', () => {
    const runs = job.steps.map((s) => s.run ?? '');
    expect(runs).toContain('npm run test --workspace=backend');
    expect(runs.join('\n')).not.toMatch(/vitest run \S/);
  });

  it('.env.example switches production to exactly the image this job tests, on its own volume', () => {
    const env = text('deploy/selfhost/.env.example').split('\n');
    expect(env.find((l) => /^# POSTGRES_IMAGE=/.test(l))).toBe(`# POSTGRES_IMAGE=${image}`);
    expect(env).toContain('# POSTGRES_VOLUME=pgdata18');
    const compose = parse(text('deploy/selfhost/docker-compose.prod.yml')) as {
      volumes: Record<string, unknown>;
      services: Record<string, { volumes?: string[]; environment?: Record<string, string> }>;
    };
    expect(Object.keys(compose.volumes)).toEqual(expect.arrayContaining(['pgdata', 'pgdata18']));
    const pg = compose.services['postgres']!;
    expect(pg.volumes).toContain('${POSTGRES_VOLUME:-pgdata}:/var/lib/postgresql/data');
    expect(pg.environment?.['PGDATA']).toBe('/var/lib/postgresql/data');
  });
});
