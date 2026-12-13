// @vitest-environment node
// Audit 2026-12-12 OPS-01 and OPS-03: images are built on GitHub-hosted runners and the production host only
// deploys them by digest. release-images.yml stays off until the owner sets MAIN_BUILD_ON_GITHUB=true; its one
// job on the host gets no token, no checkout, no install and no secret, and only hands a manifest over.
// Parses the real YAML, like workflows.test.ts; workflows-runner-trust.test.ts evaluates the runs-on expressions.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { parse } from 'yaml';

const ROOT = resolve(__dirname, '../..');
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8');
interface Step { id?: string; name?: string; run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> }
interface Job { 'runs-on': string; if?: string; permissions?: Record<string, string>; steps: Step[]; needs?: string | string[]; 'timeout-minutes'?: number }
const RAW = read('.github/workflows/release-images.yml');
const wf = parse(RAW) as { on: Record<string, unknown>; permissions: unknown; jobs: Record<string, Job> };
const build = wf.jobs['build']!;
const deploy = wf.jobs['deploy']!;
const runOf = (j: Job) => j.steps.map((s) => s.run ?? '').join('\n');

describe('release-images.yml: built on GitHub, deployed by digest (OPS-01, OPS-03)', () => {
  it('follows a completed CI run on main and starts with no permissions', () => {
    expect(wf.on).toEqual({ workflow_run: { workflows: ['CI'], branches: ['main'], types: ['completed'] } });
    expect(wf.permissions).toEqual({});
  });

  it('is off until the owner sets MAIN_BUILD_ON_GITHUB=true (both jobs)', () => {
    for (const j of [build, deploy]) expect(j.if).toContain("vars.MAIN_BUILD_ON_GITHUB == 'true'");
    expect(deploy.if).toContain("vars.RUNNER_DEPLOY != ''");
  });

  it('builds on a GitHub-hosted runner with read access to the code and write access to packages only', () => {
    expect(build['runs-on']).toBe('ubuntu-latest');
    // id-token and attestations: only for actions/attest-build-provenance (OPS-03 provenance).
    expect(build.permissions).toEqual({ contents: 'read', packages: 'write', 'id-token': 'write', attestations: 'write' });
    expect(build['timeout-minutes']).toBeGreaterThan(0);
    const checkout = build.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
    expect(checkout?.with?.['ref']).toBe('${{ github.event.workflow_run.head_sha }}');
    expect(checkout?.with?.['persist-credentials']).toBe(false);
  });

  it('runs the builder on a BuildKit image pinned by digest or listed for pin-image-digests.sh --write (OPS-03)', () => {
    const step = build.steps.find((s) => (s.run ?? '').includes('docker buildx create'));
    expect(step?.run).toContain('--driver-opt "image=$BUILDKIT_IMAGE"');
    const image = String(step?.env?.['BUILDKIT_IMAGE'] ?? '');
    expect(image).toMatch(/^moby\/buildkit:[A-Za-z0-9._-]+(@sha256:[0-9a-f]{64})?$/);
    if (!image.includes('@sha256:')) {
      const pending = read('deploy/selfhost/image-digests.pending').split('\n').map((l) => l.replace(/#.*/, '').trim());
      expect(pending).toContain(image);
    }
  });

  it('logs in to GHCR with the job token on stdin and uses no other secret', () => {
    expect(runOf(build)).toContain('docker login ghcr.io -u "$GHCR_USER" --password-stdin');
    expect([...RAW.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1])).toEqual(['GITHUB_TOKEN']);
  });

  it('pushes the four images with BuildKit provenance and an SBOM, and hands over each digest', () => {
    const run = runOf(build);
    expect(run).toContain('--provenance=mode=max');
    expect(run).toContain('--sbom=true');
    expect(run).toContain('--push');
    for (const img of ['build backend backend', 'build backend_tools backend-tools', 'build keycloak keycloak', 'build proxy proxy']) {
      expect(run).toContain(img);
    }
    expect(run).toContain('containerimage.digest');
    expect(run).toContain('org.opencontainers.image.revision=$COMMIT');
  });

  it('builds the frontend with the same args the host will compare (scripts/frontend-build-args.sh)', () => {
    expect(runOf(build)).toContain('deploy/selfhost/scripts/frontend-build-args.sh');
    expect(read('deploy/selfhost/scripts/deploy-release.sh')).toContain('scripts/frontend-build-args.sh');
  });

  it('attests the build provenance of each of the four pushed images, by digest, after they are pushed (OPS-03)', () => {
    const steps = build.steps;
    const pushAt = steps.findIndex((s) => s.id === 'push');
    const attest = steps.map((s, i) => ({ s, i })).filter(({ s }) => s.uses?.startsWith('actions/attest-build-provenance@'));
    expect(attest.map(({ s }) => s.with?.['subject-name'])).toEqual(
      ['backend', 'backend_tools', 'keycloak', 'proxy'].map((o) => `\${{ steps.push.outputs.${o}_name }}`),
    );
    for (const { s, i } of attest) {
      expect(i).toBeGreaterThan(pushAt);
      expect(s.uses).toMatch(/^actions\/attest-build-provenance@[0-9a-f]{40}$/);
      expect(String(s.with?.['subject-digest'])).toMatch(/^\$\{\{ steps\.push\.outputs\.[a-z_]+_digest \}\}$/);
      expect(s.with?.['push-to-registry']).toBe(true);
    }
    const run = runOf(build);
    expect(run).toContain('echo "${out}_name=$name"; echo "${out}_digest=$digest"');
    // Only the build job may mint an OIDC token or write attestations.
    expect(JSON.stringify(deploy.permissions ?? {})).not.toMatch(/id-token|attestations/);
    expect(JSON.stringify(wf.permissions)).not.toMatch(/id-token|attestations/);
  });

  it('publishes the release pointer for hosts that pull, last, with one label per manifest key (pull model)', () => {
    const steps = build.steps;
    const at = steps.findIndex((s) => (s.run ?? '').includes('travelmap-release'));
    expect(at).toBe(steps.length - 1);
    const attestAt = steps.flatMap((s, i) => (s.uses?.startsWith('actions/attest-build-provenance@') ? [i] : []));
    expect(attestAt.length).toBe(4);
    expect(at).toBeGreaterThan(Math.max(...attestAt));
    const run = steps[at]!.run!;
    expect(run).toContain('name="ghcr.io/${GITHUB_REPOSITORY_OWNER,,}/travelmap-release"');
    expect(run).toContain('--tag "$name:main"');
    expect(run).toContain('--provenance=false --sbom=false');
    // The keys the host reads: the same in the workflow, pull-release.sh and deploy-release.sh's strict reader.
    const keys = ['RELEASE_COMMIT', 'BACKEND_IMAGE', 'BACKEND_TOOLS_IMAGE', 'KEYCLOAK_IMAGE', 'PROXY_IMAGE', 'FRONTEND_BUILD_ARGS'];
    expect([...run.matchAll(/--label "tplan\.release\.([A-Z_]+)=/g)].map((m) => m[1])).toEqual(keys);
    const pull = read('deploy/selfhost/scripts/pull-release.sh');
    expect(pull).toContain(`keys = [${keys.map((k) => `"${k}"`).join(', ')}]`);
    expect(read('deploy/selfhost/scripts/deploy-release.sh')).toContain(`case "$key" in ${keys.join('|')}) ;;`);
    // The same reference check as the host job before anything is published.
    expect(run).toContain('travelmap-(backend|backend-tools|keycloak|proxy)@sha256:[0-9a-f]{64}$ ]]');
  });

  it('the host job has no token, no checkout, no action, no install, no docker and no secret', () => {
    expect(deploy.permissions).toEqual({});
    expect(deploy.needs).toBe('build');
    for (const s of deploy.steps) expect(s.uses, s.name).toBeUndefined();
    const run = runOf(deploy);
    expect(run).not.toMatch(/\bnpm\b|\bnpx\b|\bdocker\b|\bsudo\b|\bcurl\b|\bgit\b/);
    expect(JSON.stringify(deploy)).not.toMatch(/secrets\./);
  });

  it('the host job accepts only GHCR images of this kit pinned by digest', () => {
    const m = /=~ (\^ghcr[^ ]+\$) \]\]/.exec(runOf(deploy));
    expect(m).not.toBeNull();
    const re = new RegExp(m![1]!);
    const d = 'a'.repeat(64);
    expect(re.test(`ghcr.io/owner/travelmap-backend@sha256:${d}`)).toBe(true);
    expect(re.test(`ghcr.io/owner/travelmap-proxy@sha256:${d}`)).toBe(true);
    expect(re.test('ghcr.io/owner/travelmap-backend:latest')).toBe(false);
    expect(re.test(`docker.io/evil/travelmap-backend@sha256:${d}`)).toBe(false);
    expect(re.test(`ghcr.io/owner/other@sha256:${d}`)).toBe(false);
    expect(re.test(`ghcr.io/owner/travelmap-backend@sha256:${d};rm`)).toBe(false);
  });

  it('the manifest lands in the spool atomically (temp file, then mv)', () => {
    const run = runOf(deploy);
    expect(run).toMatch(/> "\$tmp"/);
    expect(run).toContain('mv -f "$tmp" "$SPOOL/release-$COMMIT.env"');
  });

  it('every action is pinned by commit SHA', () => {
    for (const m of RAW.matchAll(/uses:\s*(\S+)/g)) expect(m[1]).toMatch(/@[0-9a-f]{40}$/);
  });
});

describe('what the host deploys can be the GitHub-built images (compose and Dockerfiles)', () => {
  it('each image of ours can be replaced by a release reference, and defaults to the local build', () => {
    const prod = read('deploy/selfhost/docker-compose.prod.yml');
    for (const [v, local] of [['BACKEND_IMAGE', 'backend'], ['BACKEND_TOOLS_IMAGE', 'backend-tools'], ['KEYCLOAK_IMAGE', 'keycloak']]) {
      expect(prod).toContain(`image: \${${v}:-\${COMPOSE_PROJECT_NAME:-travelmap}-${local}:local}`);
    }
    expect(read('deploy/selfhost/docker-compose.frontend.yml')).toContain('image: ${PROXY_IMAGE:-${COMPOSE_PROJECT_NAME:-travelmap}-proxy:local}');
  });

  it.each(['deploy/selfhost/backend/Dockerfile', 'deploy/selfhost/frontend/Dockerfile'])('%s: npm ci runs without lifecycle scripts (OPS-04)', (file) => {
    const lines = read(file).split('\n').filter((l) => /\bnpm ci\b/.test(l) && !l.trim().startsWith('#'));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toContain('--ignore-scripts');
  });
});
