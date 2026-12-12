#!/usr/bin/env node
/**
 * Agent PR review, publish job. Holds the only write permission of the workflow (pull-requests: write) and no
 * secret; runs no model and nothing from the pull request. Reads the review artifact, validates it again and keeps
 * at most ONE comment on the pull request: it edits its own earlier comment (found by MARKER) or creates one.
 *
 *   node scripts/agents/publish-review.mjs <review.json>
 *
 * Environment: GH_TOKEN, GITHUB_REPOSITORY, GITHUB_EVENT_PATH (pull request number and head commit).
 * It only calls the issue-comments endpoints: never a review, an approval, a merge or a push.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { MARKER, renderComment, validateReview } from './review-schema.mjs';

const API = 'https://api.github.com';
const BOT = 'github-actions[bot]';

export async function gh(fetchImpl, token, method, path, body) {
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

/** The agent's own earlier comment on the pull request, if any (author github-actions[bot] and the marker). */
export async function findOwnComment({ fetchImpl, token, repo, pr }) {
  for (let page = 1; page <= 10; page++) {
    const list = await gh(fetchImpl, token, 'GET', `/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`);
    const own = list.find((c) => c.user?.login === BOT && typeof c.body === 'string' && c.body.startsWith(MARKER));
    if (own) return own;
    if (list.length < 100) return null;
  }
  return null;
}

/**
 * Publish one review. Returns 'created', 'updated' or 'skipped' (no findings and no earlier comment: nothing to say).
 */
export async function publish({ review, sha, repo, pr, token, fetchImpl = fetch }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error('bad GITHUB_REPOSITORY');
  if (!Number.isInteger(pr) || pr <= 0) throw new Error('bad pull request number');
  const own = await findOwnComment({ fetchImpl, token, repo, pr });
  if (!own && review.findings.length === 0) return 'skipped';
  const body = renderComment(review, sha);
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
    const files = (Array.isArray(raw.changedFiles) ? raw.changedFiles : []).filter((f) => typeof f === 'string');
    const review = validateReview(raw, new Set(files));
    review.dropped += Number.isInteger(raw.dropped) && raw.dropped > 0 ? Math.min(raw.dropped, 1000) : 0;
    const ev = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
    const result = await publish({
      review,
      sha: ev.pull_request?.head?.sha,
      repo: process.env.GITHUB_REPOSITORY ?? '',
      pr: ev.pull_request?.number,
      token: process.env.GH_TOKEN ?? '',
    });
    console.log(`Review comment ${result}: ${review.findings.length} finding(s).`);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
