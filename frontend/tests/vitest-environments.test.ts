// @vitest-environment node
// Audit 2026-12-12 QA-10: jsdom is the default environment (vitest.config.ts) and building one costs about a second
// and a half per file, so every file paid it, also the many that never touch a DOM (source scanners, workflow and
// token guards, pure logic). Those declare `// @vitest-environment node` on their first line. This keeps it so:
// a test file that imports no app code and calls no DOM API runs in node, and the node share of the suite does not
// quietly drop back. A file that needs the DOM simply leaves the line out (or says jsdom).
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const ROOT = resolve(__dirname, '..');

function testFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (name === 'node_modules' || name.startsWith('.')) return [];
    if (statSync(full).isDirectory()) return testFiles(full);
    return name.endsWith('.test.ts') ? [full] : [];
  });
}

const files = [...testFiles(join(ROOT, 'tests')), ...testFiles(join(ROOT, 'src'))].map((f) => ({
  file: relative(ROOT, f),
  src: readFileSync(f, 'utf8'),
}));

const PRAGMA = /^\/\/ @vitest-environment (\w+)\s*$/m;
const envOf = (src: string): string => PRAGMA.exec(src)?.[1] ?? 'jsdom';
const imports = (src: string): string[] => [...src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
/** Imports app or other local code, whose behaviour may depend on the environment. */
const importsLocal = (src: string): boolean => imports(src).some((m) => m.startsWith('@/') || m.startsWith('.') || m.startsWith('/'));
/** Calls a DOM API (a constructor or global that node does not have). */
const DOM_API = /\bnew (DOMParser|JSDOM|Event|CustomEvent|KeyboardEvent|MouseEvent)\b|\b(document|window|localStorage|sessionStorage)\.|\bHTML\w*Element\b/;

describe('vitest environments (QA-10)', () => {
  it('reads the suite (not vacuous)', () => {
    expect(files.length).toBeGreaterThan(300);
  });

  it('the pragma, when present, is on the first line and names node or jsdom', () => {
    for (const { file, src } of files) {
      const env = PRAGMA.exec(src);
      if (!env) continue;
      expect(['node', 'jsdom'], file).toContain(env[1]);
      expect(src.split('\n')[0], `${file}: the environment pragma goes on line 1`).toMatch(/^\/\/ @vitest-environment (node|jsdom)$/);
    }
  });

  it('a test file that imports no app code and calls no DOM API runs in node', () => {
    const missing = files.filter(({ src }) => !importsLocal(src) && !DOM_API.test(src) && envOf(src) !== 'node').map((f) => f.file);
    expect(missing, 'add `// @vitest-environment node` as their first line').toEqual([]);
  });

  it('at least a third of the files run in node (the split does not quietly go back to jsdom everywhere)', () => {
    const node = files.filter(({ src }) => envOf(src) === 'node').length;
    expect(node).toBeGreaterThanOrEqual(Math.ceil(files.length / 3));
  });
});
