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
