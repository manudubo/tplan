// @vitest-environment node
// Build toolchain floor: Vite 8 needs Node 20.19+/22.12+ but Vitest 5 needs 22.12+/24+/26+ (its own engines), so
// `engines` follows the stricter one, and every workflow that
// builds or tests, and the Docker build image must not drop below that, and the toolchain majors
// must not silently slide back. Reads the real files, like workflows.test.ts.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join, resolve } from 'path';
import { parse } from 'yaml';

const ROOT = resolve(__dirname, '../..');
const WF_DIR = join(ROOT, '.github/workflows');
const pkg = JSON.parse(readFileSync(join(ROOT, 'frontend/package.json'), 'utf8')) as {
  engines: { node: string };
  devDependencies: Record<string, string>;
};

/** Lowest version a setup-node `node-version` spec can resolve to: "22" -> 22.0.0, "^22.12.0" -> 22.12.0. */
function lowestNode(spec: string): [number, number] {
  const m = /(\d+)(?:\.(\d+))?/.exec(spec.replace(/^[^\d]*/, ''));
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : [0, 0];
}
const atLeast22_12 = ([maj, min]: [number, number]) => maj > 22 || (maj === 22 && min >= 12);

describe('build toolchain', () => {
  it('frontend engines match what Vite 8 and Vitest 5 require', () => {
    expect(pkg.engines.node).toBe('^22.12.0 || ^24.0.0 || >=26.0.0');
  });

  it('vite is on the 8 line and vitest on the 5 line, with a matching coverage provider', () => {
    expect(pkg.devDependencies['vite']).toMatch(/^\^8\./);
    expect(pkg.devDependencies['vitest']).toMatch(/^\^5\./);
    expect(pkg.devDependencies['@vitest/coverage-v8']).toMatch(/^\^5\./);
  });

  it('every setup-node step in the workflows resolves to Node 22.12 or newer', () => {
    let seen = 0;
    for (const file of readdirSync(WF_DIR).filter((f) => /\.ya?ml$/.test(f))) {
      const doc = parse(readFileSync(join(WF_DIR, file), 'utf8')) as {
        jobs: Record<string, { steps?: { uses?: string; with?: Record<string, unknown> }[] }>;
      };
      for (const [job, def] of Object.entries(doc.jobs)) {
        for (const step of def.steps ?? []) {
          if (!/^actions\/setup-node@/.test(step.uses ?? '')) continue;
          seen++;
          const spec = String(step.with?.['node-version'] ?? '');
          expect(atLeast22_12(lowestNode(spec)), `${file}:${job} node-version '${spec}'`).toBe(true);
        }
      }
    }
    expect(seen).toBeGreaterThan(8);
  });

  it('the frontend Docker build runs on Node 22 (22.12+ is the current 22 tag)', () => {
    const df = readFileSync(join(ROOT, 'deploy/selfhost/frontend/Dockerfile'), 'utf8');
    expect(df).toMatch(/ARG NODE_IMAGE=\S*node:(22|24)[-.\w]*/);
  });
});
