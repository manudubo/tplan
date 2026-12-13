// @vitest-environment node
// Fake provider keys in tests must never have the shape of a real one. The deploy's secrets scan (gitleaks, every branch's
// history) flags a string that matches Google's key format, AIza plus 35 characters, as gcp-api-key whatever it says, and a
// hit blocks the GitHub Pages deploy. Commit b5d7d9c did exactly that; its fingerprint is in .gitleaksignore and the value
// was shortened. This test keeps the next fixture from doing it again.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const DIRS = ['frontend/src', 'frontend/tests', 'backend/src', 'backend/tests', 'tests/e2e', 'scripts', 'tools'];
const GCP_KEY_SHAPE = /AIza[\w-]{35}(?![\w-])/;

function files(dir: string): string[] {
  const out: string[] = [];
  // A directory a PR package does not have yet (tools/ arrives with the planner agent) has nothing to scan.
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...files(path));
    else if (/\.(ts|tsx|js|mjs|cjs|json|sh)$/.test(name)) out.push(path);
  }
  return out;
}

describe('fake provider keys in the repo', () => {
  it('no file has a string shaped like a real Google API key (AIza plus 35 characters)', () => {
    const hits = DIRS.flatMap((d) => files(join(ROOT, d)))
      .filter((f) => GCP_KEY_SHAPE.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f));
    expect(hits).toEqual([]);
  });

  it('.gitleaksignore keeps the fingerprint of the commit that already has one', () => {
    const ignore = readFileSync(join(ROOT, '.gitleaksignore'), 'utf8');
    expect(ignore).toContain(
      'b5d7d9ceac502bb408b41ef0e88960d34c798bbe:frontend/tests/ai-planner-resume-stages.test.ts:gcp-api-key:13',
    );
  });
});
