// @vitest-environment node
// Audit 2026-12-12 OPS-01 and OPS-03: the runbooks the owner follows on the live server. Every repo path they
// name must exist (a step that points to a missing script is a step the owner cannot do), and each keeps the
// parts the procedure depends on: the decision, ordered steps, how to verify and how to go back.
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '..', '..');
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8');
const RUNBOOKS = ['docs/security/ops-03-runners-efimeros.md', 'docs/security/pull-deploy-sin-runner.md', 'docs/security/ops-03-runner-microvm.md'];

// Backticked repo paths (deploy/..., docs/..., scripts/..., .github/..., frontend/...), braces expanded.
function repoPaths(md: string): string[] {
  const out: string[] = [];
  for (const [, t] of md.matchAll(/`((?:deploy|docs|scripts|\.github|frontend)\/[^`\s]+)`/g)) {
    const brace = /^(.*)\{([^}]+)\}(.*)$/.exec(t!);
    if (brace) for (const part of brace[2]!.split(',')) out.push(`${brace[1]}${part}${brace[3]}`);
    else out.push(t!);
  }
  return out;
}

describe('security runbooks (OPS-01, OPS-03)', () => {
  it.each(RUNBOOKS)('%s names only repo paths that exist', (file) => {
    const paths = repoPaths(read(file));
    expect(paths.length).toBeGreaterThan(3);
    // state/ is created on the server at run time, not committed.
    expect(paths.filter((p) => !p.includes('/state/') && !existsSync(resolve(ROOT, p)))).toEqual([]);
  });

  it('the pull model runbook decides the source, orders the steps and says how to verify and go back', () => {
    const md = read('docs/security/pull-deploy-sin-runner.md');
    expect(md).toContain('## Decisión: de dónde sale el release');
    const pasos = md.slice(md.indexOf('## Pasos'), md.indexOf('## Qué hace cuando algo falla'));
    const steps = [...pasos.matchAll(/^(\d+)\. \*\*/gm)].map((m) => Number(m[1]));
    expect(steps).toEqual([1, 2, 3, 4, 5, 6]);
    expect(md).toContain('Cómo verificás');
    expect(md).toContain('## Vuelta atrás');
    // The example units and the switch it tells the owner to use are the ones in the kit.
    expect(md).toContain('RELEASE_PULL_ENABLED');
    expect(read('deploy/selfhost/.env.example')).toContain('# RELEASE_PULL_ENABLED=false');
  });

  it('the microVM runbook takes a decision, says why, and orders the steps with a way back', () => {
    const md = read('docs/security/ops-03-runner-microvm.md');
    expect(md).toContain('## Decisión');
    // Every option it weighed has a verdict, and the ones not taken say when to revisit them.
    for (const option of ['VM KVM descartable', 'Firecracker', 'gVisor', 'Kata Containers']) expect(md).toContain(`| ${option}`);
    expect(md).toContain('**Elegida.**');
    expect(md).toContain('## Cuándo revisar');
    const pasos = md.slice(md.indexOf('## Pasos'), md.indexOf('## Qué no cambia'));
    expect([...pasos.matchAll(/^(\d+)\. \*\*/gm)].map((m) => Number(m[1]))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(pasos).toContain('Cómo verificás');
    expect(pasos).toContain('Vuelta atrás');
    // The API token stays on the host; only the one-job JIT config goes into the VM, never on argv.
    expect(md).toContain('nunca entra a la VM');
    expect(read('docs/security/ops-03-runners-efimeros.md')).toContain('`docs/security/ops-03-runner-microvm.md`');
  });

  it('the OPS-03 runbook points to the pull model', () => {
    expect(read('docs/security/ops-03-runners-efimeros.md')).toContain('`docs/security/pull-deploy-sin-runner.md`');
  });
});
