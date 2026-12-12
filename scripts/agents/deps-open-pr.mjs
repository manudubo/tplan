#!/usr/bin/env node
/**
 * Agent deps update, open-pr job. Holds the only write permissions of the workflow (contents: write and
 * pull-requests: write) and no secret; installs nothing and runs no package code. It reads the lockfiles the prepare
 * job produced, checks them again against the base commit (deps-guard.mjs checkLock), and opens ONE pull request:
 *
 *   node scripts/agents/deps-open-pr.mjs <artifact-dir>
 *
 * The commit is built through the Git data API (blobs, tree, commit, a new ref under refs/heads/agent/), so no
 * token is ever written to disk. It only touches LOCKFILES, never package.json, never main or another existing
 * branch, and it skips the run while an earlier agent pull request is still open. It never merges, approves or
 * turns on merging by itself: a human reads the pull request.
 *
 * Environment: GH_TOKEN, GITHUB_REPOSITORY, BASE_SHA (the commit the prepare job updated), GITHUB_RUN_ID.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkLock } from './deps-guard.mjs';
import { gh } from './publish-review.mjs';

export const LOCKFILES = ['package-lock.json', 'tests/package-lock.json'];
export const BRANCH_PREFIX = 'agent/deps-update-';
export const MARKER = '<!-- tplan-agent-deps-update -->';
const MAX_ROWS = 60;

/** The lockfiles that changed, each validated against the base copy: [{ file, content, report }]. Throws on a problem. */
export function collect(artifactDir, baseDir) {
  const out = [];
  for (const file of LOCKFILES) {
    const next = path.join(artifactDir, file);
    if (!fs.existsSync(next)) continue;
    const content = fs.readFileSync(next, 'utf8');
    const report = checkLock(JSON.parse(fs.readFileSync(path.join(baseDir, file), 'utf8')), JSON.parse(content));
    if (report.errors.length) throw new Error(`${file}: ${report.errors.slice(0, 5).join('; ')}`);
    if (report.changes.length) out.push({ file, content, report });
  }
  return out;
}

/** Pull request body: what moved, by package and version only (names and versions passed the guard's regexes). */
export function prBody(items, baseSha) {
  const lines = [MARKER, 'Actualizacion de dependencias transitivas dentro de los rangos de package.json (agente deps update).', ''];
  lines.push('Complementa a Dependabot: no toca package.json ni dependencias directas fuera de rango, respeta el cooldown de 7 dias');
  lines.push('y la retencion de Playwright de `.github/dependabot.yml`. Instalado con `--ignore-scripts`; typecheck y tests del');
  lines.push(`frontend pasaron en el job prepare sobre ${String(baseSha).slice(0, 12)}.`, '');
  lines.push('Este PR lo abrio GITHUB_TOKEN, asi que CI no arranca solo: cerralo y reabrilo (o empuja un commit) para que corra.', '');
  for (const { file, report } of items) {
    lines.push(`**${file}**: ${report.changes.length} cambio(s)`, '', '| Paquete | Antes | Despues |', '|---|---|---|');
    for (const c of report.changes.slice(0, MAX_ROWS)) lines.push(`| ${c.path.replace(/\|/g, '')} | ${c.from ?? '-'} | ${c.to ?? '-'} |`);
    if (report.changes.length > MAX_ROWS) lines.push(`| ... ${report.changes.length - MAX_ROWS} mas | | |`);
    lines.push('');
    for (const n of report.notes) lines.push(`- Revisar: ${n}`);
    if (report.notes.length) lines.push('');
  }
  lines.push('---', '_Generado por el workflow Agent deps update (docs/design/agentes-repo.md). Nada se mergea solo._');
  return lines.join('\n');
}

export async function openPr({ items, repo, baseSha, runId, token, fetchImpl = fetch, today = new Date() }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('bad GITHUB_REPOSITORY');
  if (!/^[0-9a-f]{40}$/.test(baseSha)) throw new Error('bad BASE_SHA');
  if (items.length === 0) return { result: 'no-changes' };
  const call = (method, p, body) => gh(fetchImpl, token, method, `/repos/${repo}${p}`, body);
  const open = await call('GET', '/pulls?state=open&per_page=100');
  const earlier = open.find((p) => String(p.head?.ref ?? '').startsWith(BRANCH_PREFIX));
  if (earlier) return { result: 'skipped-open', number: earlier.number };
  const base = await call('GET', `/git/commits/${baseSha}`);
  const tree = [];
  for (const it of items) {
    const blob = await call('POST', '/git/blobs', { content: Buffer.from(it.content, 'utf8').toString('base64'), encoding: 'base64' });
    tree.push({ path: it.file, mode: '100644', type: 'blob', sha: blob.sha });
  }
  const newTree = await call('POST', '/git/trees', { base_tree: base.tree.sha, tree });
  const commit = await call('POST', '/git/commits', {
    message: 'chore(deps): actualizar dependencias transitivas del lockfile (agente)',
    tree: newTree.sha,
    parents: [baseSha],
  });
  const branch = `${BRANCH_PREFIX}${today.toISOString().slice(0, 10)}-${String(runId).replace(/\D/g, '')}`;
  await call('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: commit.sha });
  const pr = await call('POST', '/pulls', {
    title: 'chore(deps): actualizar dependencias transitivas (agente)',
    head: branch,
    base: 'main',
    body: prBody(items, baseSha),
    maintainer_can_modify: true,
  });
  return { result: 'opened', number: pr.number, branch };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const items = collect(process.argv[2], process.cwd());
    const r = await openPr({
      items,
      repo: process.env.GITHUB_REPOSITORY ?? '',
      baseSha: process.env.BASE_SHA ?? '',
      runId: process.env.GITHUB_RUN_ID ?? '0',
      token: process.env.GH_TOKEN ?? '',
    });
    console.log(`deps update: ${r.result}${r.number ? ` #${r.number}` : ''}`);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
