#!/usr/bin/env node
// PostToolUse hook for Edit/Write (audit 2026-12-12, AI-05): after a .ts file in frontend/ or backend/ changes,
// type-check that workspace and hand the errors back to the agent (exit 2 puts stderr in front of it). The edit
// itself already happened; this only reports.
import { spawnSync } from 'node:child_process';
import { dirname, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** The workspace to type-check for a touched file, or null. */
export function workspaceFor(file, root = ROOT) {
  if (!/\.(?:ts|tsx|mts)$/.test(String(file ?? ''))) return null;
  const rel = relative(root, resolve(root, file));
  if (rel.startsWith('..')) return null;
  const top = rel.split(sep)[0];
  return top === 'frontend' || top === 'backend' ? top : null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => (input += c));
  process.stdin.on('end', () => {
    let file = '';
    try {
      file = JSON.parse(input)?.tool_input?.file_path ?? '';
    } catch {
      process.exit(0);
    }
    const ws = workspaceFor(file);
    if (!ws) process.exit(0);
    const run = spawnSync('npx', ['tsc', '--noEmit', '--pretty', 'false'], { cwd: resolve(ROOT, ws), encoding: 'utf8', timeout: 120_000 });
    if (run.status === 0) process.exit(0);
    const out = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim().split('\n').slice(0, 30).join('\n');
    process.stderr.write(`Type errors in ${ws} after this edit:\n${out}\n`);
    process.exit(2);
  });
}
