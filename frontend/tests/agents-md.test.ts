// @vitest-environment node
// AGENTS.md is the one source of agent instructions (audit 2026-12-12, wave 5 S). This test keeps it honest:
// every repo path it names exists, every `npm run` command exists in the workspace its row names, and the local
// ports match the config files they come from.
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(__dirname, '..', '..');
const read = (rel: string) => readFileSync(resolve(ROOT, rel), 'utf8');
const agents = read('AGENTS.md');
const ticked = [...new Set([...agents.matchAll(/`([^`]+)`/g)].map((m) => m[1]))];

// Paths written relative to a folder the surrounding sentence names.
const BASES = ['', 'frontend/', 'frontend/src/', 'frontend/src/pages/', 'deploy/selfhost/scripts/'];

describe('AGENTS.md', () => {
  it('names only repo paths that exist', () => {
    const paths = ticked.filter((t) => /^[\w.-]+(\/[\w.-]*)+$/.test(t) && !t.startsWith('/'));
    expect(paths.length).toBeGreaterThan(20);
    const missing = paths.filter((p) => !BASES.some((b) => existsSync(resolve(ROOT, b + p))));
    expect(missing).toEqual([]);
  });

  it('lists npm scripts that exist in the workspace of each row', () => {
    const where: Record<string, string> = { root: 'package.json', '`frontend/`': 'frontend/package.json', '`backend/`': 'backend/package.json', '`tests/`': 'tests/package.json' };
    const rows = agents.split('\n').filter((l) => /^\| (root|`\w+\/`) \| `npm (run )?[\w:-]+`/.test(l));
    expect(rows.length).toBeGreaterThan(8);
    for (const row of rows) {
      const [, ws, cmd] = /^\| (root|`\w+\/`) \| `([^`]+)`/.exec(row)!;
      const script = /^npm run ([\w:-]+)/.exec(cmd)?.[1] ?? (cmd === 'npm test' ? 'test' : null);
      if (!script) continue;
      const scripts = JSON.parse(read(where[ws])).scripts ?? {};
      expect(Object.keys(scripts), `${ws} ${cmd}`).toContain(script);
    }
  });

  it('gives the local ports the config files use', () => {
    expect(agents).toContain('http://localhost:5173/PruebaMapJapan/');
    expect(read('frontend/vite.config.ts')).toMatch(/port: 5173/);
    expect(agents).toContain('http://localhost:8787/api');
    expect(read('backend/src/dev.ts')).toMatch(/\|\| 8787/);
    expect(agents).toContain('http://localhost:8080');
    expect(read('.env.example')).toContain('KEYCLOAK_URL=http://localhost:8080');
    expect(agents).toContain('http://localhost:8280');
    expect(read('scripts/ci/local-real-stack.sh')).toContain('KC_PORT="${KC_PORT:-8280}"');
  });

  it('is what CLAUDE.md, GEMINI.md and the Copilot file point to', () => {
    expect(read('CLAUDE.md')).toMatch(/^@AGENTS\.md$/m);
    expect(read('GEMINI.md')).toContain('AGENTS.md');
    expect(read('.github/copilot-instructions.md')).toContain('AGENTS.md');
    expect(existsSync(resolve(ROOT, '.claudeignore'))).toBe(false);
  });
});
