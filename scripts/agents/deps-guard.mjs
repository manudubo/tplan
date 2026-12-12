#!/usr/bin/env node
/**
 * Agent deps update, prepare job (audit 2026-12-12, annex 13, Frente 1 and OPS-04). Complements Dependabot: Dependabot
 * bumps direct dependencies (grouped minor and patch, monthly); this agent refreshes the rest of the lockfile, the
 * transitive packages, inside the ranges package.json already allows. It never edits package.json.
 *
 *   node scripts/agents/deps-guard.mjs update <dir>                      npm update of the lockfile in <dir>
 *   node scripts/agents/deps-guard.mjs check <before> <after> <out.json> compare two lockfiles, exit 1 on a problem
 *
 * update runs `npm update --package-lock-only --ignore-scripts --before=<7 days ago>` (no install, no lifecycle
 * script, only releases at least a week old, like Dependabot's cooldown) on every package except HOLD.
 * check rejects a held package that moved, a major or a downgrade, a package outside the npm registry or without
 * a sha512 integrity, and a lockfile version change; it lists new packages that declare install scripts.
 * No dependencies.
 */
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Same hold as .github/dependabot.yml: Playwright 1.61+ fails tests/e2e/idp-passkey-last.spec.ts on the CI host.
export const HOLD = ['@playwright/test', 'playwright', 'playwright-core'];
export const COOLDOWN_DAYS = 7;
export const REGISTRY = 'https://registry.npmjs.org/';
const NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Package name of a lockfile entry path (node_modules/a/node_modules/@s/b -> @s/b), or null for workspaces. */
export function nameOf(path) {
  const i = path.lastIndexOf('node_modules/');
  return i < 0 ? null : path.slice(i + 'node_modules/'.length);
}

/** Every registry package of the lockfile, by path: { [path]: { name, version, resolved, integrity, hasInstallScript } }. */
export function entries(lock) {
  const out = {};
  for (const [path, e] of Object.entries(lock?.packages ?? {})) {
    const name = nameOf(path);
    if (!name || e.link) continue;
    out[path] = { name: e.name ?? name, version: e.version, resolved: e.resolved, integrity: e.integrity, hasInstallScript: !!e.hasInstallScript };
  }
  return out;
}

/** The names to pass to npm update: every package of the lockfile except the held ones, sorted, valid names only. */
export function updateNames(lock, hold = HOLD) {
  const names = new Set(Object.values(entries(lock)).map((e) => e.name));
  return [...names].filter((n) => NAME_RE.test(n) && !hold.includes(n)).sort();
}

/** The cooldown date for npm --before, as YYYY-MM-DD. */
export function beforeDate(now = new Date(), days = COOLDOWN_DAYS) {
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

/** The npm update argument list (spawned without a shell). */
export function updateArgs(names, before) {
  return ['update', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund', `--before=${before}`, ...names];
}

const parse = (v) => {
  const m = SEMVER_RE.exec(String(v));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
/** Compare two versions: -1, 0 or 1; null when either is not semver. */
export function cmp(a, b) {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
/** A breaking bump: the major moved, or the minor of a 0.x, or the patch of a 0.0.x. */
export function isBreaking(from, to) {
  const x = parse(from);
  const y = parse(to);
  if (!x || !y) return true;
  if (x[0] !== y[0]) return true;
  if (x[0] === 0 && x[1] !== y[1]) return true;
  return x[0] === 0 && x[1] === 0 && x[2] !== y[2];
}

/** { changes, errors, notes } for one lockfile before and after the update. */
export function checkLock(before, after, hold = HOLD) {
  const errors = [];
  const notes = [];
  const changes = [];
  if (before?.lockfileVersion !== after?.lockfileVersion) errors.push(`lockfileVersion changed (${before?.lockfileVersion} -> ${after?.lockfileVersion})`);
  const a = entries(before);
  const b = entries(after);
  for (const path of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[path];
    const y = b[path];
    if (x && y && x.version === y.version && x.resolved === y.resolved && x.integrity === y.integrity) continue;
    const name = (y ?? x).name;
    const kind = !x ? 'added' : !y ? 'removed' : 'changed';
    changes.push({ path, name, from: x?.version ?? null, to: y?.version ?? null, kind });
    if (!NAME_RE.test(name)) errors.push(`${path}: invalid package name`);
    if (hold.includes(name)) errors.push(`${name} is held (dependabot.yml) and changed ${x?.version ?? '-'} -> ${y?.version ?? '-'}`);
    if (x && y) {
      const c = cmp(x.version, y.version);
      if (c === null) errors.push(`${path}: version is not semver (${x.version} -> ${y.version})`);
      else if (c > 0) errors.push(`${path}: downgrade ${x.version} -> ${y.version}`);
      else if (isBreaking(x.version, y.version)) errors.push(`${path}: breaking bump ${x.version} -> ${y.version}`);
    }
    if (y) {
      if (!parse(y.version)) errors.push(`${path}: version is not semver (${y.version})`);
      if (typeof y.resolved !== 'string' || !y.resolved.startsWith(REGISTRY)) errors.push(`${path}: resolved outside ${REGISTRY}`);
      if (typeof y.integrity !== 'string' || !y.integrity.startsWith('sha512-')) errors.push(`${path}: no sha512 integrity`);
      if (y.hasInstallScript && !x?.hasInstallScript) notes.push(`${name}@${y.version} declares an install script (not run: --ignore-scripts)`);
    }
  }
  changes.sort((p, q) => p.path.localeCompare(q.path));
  return { changes, errors, notes };
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function runUpdate(dir, { spawn = spawnSync, now = new Date() } = {}) {
  const names = updateNames(readJson(`${dir}/package-lock.json`));
  const args = updateArgs(names, beforeDate(now));
  const r = spawn('npm', args, { cwd: dir, stdio: 'inherit', env: { ...process.env, npm_config_ignore_scripts: 'true' } });
  if (r.status !== 0) throw new Error(`npm update failed in ${dir} (exit ${r.status})`);
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'update' && rest[0]) {
      runUpdate(rest[0]);
    } else if (cmd === 'check' && rest.length === 3) {
      const report = checkLock(readJson(rest[0]), readJson(rest[1]));
      fs.writeFileSync(rest[2], JSON.stringify(report, null, 2));
      for (const n of report.notes) console.log(`note: ${n}`);
      for (const e of report.errors) console.error(`::error::${e}`);
      console.log(`${report.changes.length} lockfile change(s), ${report.errors.length} problem(s).`);
      if (report.errors.length) process.exit(1);
    } else {
      console.error('usage: deps-guard.mjs update <dir> | check <before> <after> <out.json>');
      process.exit(2);
    }
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
