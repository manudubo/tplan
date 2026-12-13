// @vitest-environment node
// The repo was renamed PruebaMapJapan -> tplan (#221) and GitHub Pages does not redirect the old path. Files that code,
// CI, deploy scripts, the IdP themes and the agent guides read must not point at the old name. History (.planning,
// docs/audits, design notes, the first migration) keeps it on purpose and is not scanned.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const SCANNED = [
  'AGENTS.md', 'CLAUDE.md', '.claude', '.github', 'config', 'deploy', 'scripts', 'keycloak', 'terraform', 'tests',
  'frontend/src', 'frontend/tests', 'frontend/build', 'backend/src', 'backend/tests',
  'docs/security', 'docs/api', 'docs/practices', 'docs/SELF-HOSTING.md',
];
const SKIP = new Set(['node_modules', 'dist', '.terraform', 'test-results', 'playwright-report']);
const KEEP = new Set(['backend/src/db/migrations/0000_initial.sql', 'frontend/tests/repo-rename-refs.test.ts']);

function walk(path: string): string[] {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return [];
  if (st.isFile()) return [path];
  return readdirSync(path).filter((n) => !SKIP.has(n)).flatMap((n) => walk(join(path, n)));
}

describe('repo rename', () => {
  it('no live file points at the old repo name', () => {
    const hits = SCANNED.flatMap((p) => walk(join(ROOT, p)))
      .map((f) => relative(ROOT, f))
      .filter((f) => !KEEP.has(f) && !/\.(png|jpe?g|webp|gif|ico|woff2?|zip|gz)$/.test(f))
      .filter((f) => /pruebamapjapan/i.test(readFileSync(join(ROOT, f), 'utf8')));
    expect(hits).toEqual([]);
  });
});
