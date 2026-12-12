#!/usr/bin/env node
// PreToolUse hook for Bash (audit 2026-12-12, AI-05). Second line of defence after the deny rules in
// .claude/settings.json: it reads the tool call as JSON on stdin and exits 2 with a reason to block it.
// Blocks:
//   - installing a package that is in no package-lock.json of the repo (npm install/i/add, npx -y, pnpm/yarn add)
//   - piping a download into a shell (curl ... | sh)
//   - touching secret files (.env, .env.*, *.tfvars, *.tfstate*, run-env.sh, .dev.vars; *.example is fine)
//   - commands that reach a remote host (ssh, scp, rsync to host:, tailscale, kcadm, docker -H / DOCKER_HOST)
// Exit 0 lets the call through; everything else is left to the permission rules.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LOCKFILES = ['package-lock.json', 'tests/package-lock.json'];

/** Package names in the repo's lockfiles (every node_modules/<name> entry). */
export function lockedPackages(root = ROOT) {
  const names = new Set();
  for (const rel of LOCKFILES) {
    const file = join(root, rel);
    if (!existsSync(file)) continue;
    const lock = JSON.parse(readFileSync(file, 'utf8'));
    for (const key of Object.keys(lock.packages ?? {})) {
      const m = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)$/.exec(key);
      if (m) names.add(m[1]);
    }
  }
  return names;
}

/** `left-pad@1.3.0` -> `left-pad`, `@scope/x@2` -> `@scope/x`; paths, URLs and git specs are returned as is. */
function packageName(spec) {
  if (/^(?:\.|\/|file:|git[+:]|https?:|github:)/.test(spec)) return spec;
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
  return at > 0 ? spec.slice(0, at) : spec;
}

const SECRET = /(?:^|[\s/'"=])(?:\.env(?:\.(?!example\b)[\w.-]+)?|[\w.-]*\.tfvars|[\w.-]*\.tfstate[\w.-]*|run-env\.sh|\.dev\.vars)(?=$|[\s'";|&)])/;

/** Returns a reason to block, or null. */
export function checkCommand(command, locked = lockedPackages()) {
  const cmd = String(command ?? '');
  for (const segment of cmd.split(/&&|\|\||;|\n/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    while (words.length && /^\w+=/.test(words[0])) words.shift();
    const [tool, sub, ...rest] = words;
    let specs = [];
    if (tool === 'npm' && ['install', 'i', 'add', 'in'].includes(sub)) specs = rest;
    else if ((tool === 'pnpm' || tool === 'yarn') && sub === 'add') specs = rest;
    else if (tool === 'npx' && [sub, ...rest].some((w) => w === '-y' || w === '--yes')) specs = [sub, ...rest].filter((w) => w !== '-y' && w !== '--yes').slice(0, 1);
    const unknown = specs.filter((w) => !w.startsWith('-')).map(packageName).filter((name) => !locked.has(name));
    if (unknown.length) return `Package not in any package-lock.json: ${unknown.join(', ')}. A new dependency is a change the owner reviews (AGENTS.md, Hard limits).`;
  }
  if (/\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/.test(cmd)) return 'Piping a download into a shell is blocked.';
  if (SECRET.test(cmd)) return 'This command touches a secret file (.env, *.tfvars, *.tfstate, run-env.sh, .dev.vars). Use the *.example files.';
  if (/(?:^|[\s;&|(])(?:ssh|scp|tailscale|kcadm(?:\.sh)?)(?=\s|$)/.test(cmd)) return 'Commands that reach a remote host are blocked (AGENTS.md, Hard limits).';
  if (/(?:^|[\s;&|(])rsync\s[^;&|]*\S+:/.test(cmd)) return 'rsync to a remote host is blocked.';
  if (/\bdocker\s+(?:-H|--host)\b|\bDOCKER_HOST=|\bdocker\s+context\s+use\b/.test(cmd)) return 'Docker against another host is blocked.';
  return null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => (input += c));
  process.stdin.on('end', () => {
    let command = '';
    try {
      command = JSON.parse(input)?.tool_input?.command ?? '';
    } catch {
      process.exit(0);
    }
    const reason = checkCommand(command);
    if (reason) {
      process.stderr.write(`${reason}\n`);
      process.exit(2);
    }
    process.exit(0);
  });
}
