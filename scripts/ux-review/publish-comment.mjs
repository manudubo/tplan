#!/usr/bin/env node
/**
 * UX review, comment job. Holds the only write permission of the workflow (pull-requests: write) and no secret; installs
 * nothing and runs the scripts of the BASE commit, never the pull request's copy. Reads the summary artifact, validates it
 * against the closed schema with the view list of the base commit's mapping file, checks that it belongs to the pull
 * request's head commit, and keeps ONE comment on the pull request: it edits its own earlier comment (found by MARKER and the
 * author github-actions[bot]) or creates one.
 *
 *   node scripts/ux-review/publish-comment.mjs <ux-summary.json>
 *
 * Environment: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SERVER_URL, GITHUB_EVENT_PATH.
 * It only calls the issue-comments endpoints: never a review, an approval, a merge or a push.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { MARKER, renderComment, validateSummary } from './summary-schema.mjs';
import { MAP_FILE, loadMap } from './views.mjs';

const API = 'https://api.github.com';
const BOT = 'github-actions[bot]';

async function gh(fetchImpl, token, method, path, body) {
  const res = await fetchImpl(`${API}${path}`, {
    method,
    redirect: 'error',
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw new Error(`GitHub API ${method} ${path}: HTTP ${res.status}`);
  return res.status === 204 ? null : res.json();
}

async function findOwnComment({ fetchImpl, token, repo, pr }) {
  for (let page = 1; page <= 10; page++) {
    const list = await gh(fetchImpl, token, 'GET', `/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
    const own = list.find((c) => c.user?.login === BOT && typeof c.body === 'string' && c.body.startsWith(MARKER));
    if (own) return own;
    if (list.length < 100) return null;
  }
  return null;
}

/** The links of the comment, from the job's own environment only (the summary contributes a validated integer). */
export function links({ server, repo, runId, artifactId }) {
  if (!/^https:\/\/[a-z0-9.-]+$/.test(server)) throw new Error('bad GITHUB_SERVER_URL');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('bad GITHUB_REPOSITORY');
  if (!/^\d{1,20}$/.test(runId)) throw new Error('bad GITHUB_RUN_ID');
  const run = `${server}/${repo}/actions/runs/${runId}`;
  return { run, artifact: Number.isInteger(artifactId) ? `${run}/artifacts/${artifactId}` : null };
}

/** Validate and publish. Returns 'created' or 'updated'. */
export async function publish({ raw, allowedViews, headSha, repo, pr, token, server, runId, fetchImpl = fetch }) {
  const summary = validateSummary(raw, allowedViews);
  if (summary.headSha !== headSha) throw new Error('the summary belongs to another commit than the pull request head');
  if (!Number.isInteger(pr) || pr <= 0) throw new Error('bad pull request number');
  const body = renderComment(summary, links({ server, repo, runId, artifactId: summary.artifactId }));
  const own = await findOwnComment({ fetchImpl, token, repo, pr });
  if (own) {
    await gh(fetchImpl, token, 'PATCH', `/repos/${repo}/issues/comments/${own.id}`, { body });
    return 'updated';
  }
  await gh(fetchImpl, token, 'POST', `/repos/${repo}/issues/${pr}/comments`, { body });
  return 'created';
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const raw = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
    const map = loadMap(JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')));
    const ev = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const result = await publish({
      raw,
      allowedViews: map.views,
      headSha: ev.pull_request?.head?.sha,
      repo: process.env.GITHUB_REPOSITORY ?? '',
      pr: ev.pull_request?.number,
      token: process.env.GH_TOKEN ?? '',
      server: process.env.GITHUB_SERVER_URL ?? '',
      runId: process.env.GITHUB_RUN_ID ?? '',
    });
    console.log(`UX review comment ${result}.`);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
