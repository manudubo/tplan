#!/usr/bin/env node
/**
 * Publish job of .github/workflows/qa-continuous-audit.yml (audit 2026-12-12 AI-01, OPS-06).
 *
 *   node scripts/qa/publish-issues.mjs <findings.json> <run-date>
 *
 * Reads only the findings file the analysis job uploaded, validates it again (the analysis job handled
 * untrusted content, so its output is untrusted too), skips bugs whose title matches an open qa-bot issue
 * and opens at most five issues with inert, quoted bodies. Needs GH_TOKEN with issues: write and nothing else.
 * QA_PUBLISH_DRY_RUN=1 prints what it would create instead of calling gh.
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { validateFindings, issueTitle, issueBody, titleKey } from './qa-findings.mjs';

const RUN_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function plan(findings, runDate, openTitles) {
  if (!RUN_DATE.test(runDate)) throw new Error(`bad run date '${runDate}'`);
  const open = new Set(openTitles.map(titleKey));
  const { bugs } = validateFindings(findings);
  return bugs
    .filter((b) => !open.has(titleKey(b.title)))
    .map((b) => ({ title: issueTitle(b, runDate), body: issueBody(b, runDate) }));
}

function gh(args, opts = {}) {
  return execFileSync('gh', args, { encoding: 'utf8', ...opts });
}

function main() {
  const [file, runDate] = process.argv.slice(2);
  if (!file || !runDate) {
    console.error('usage: publish-issues.mjs <findings.json> <run-date>');
    process.exit(2);
  }
  const dry = process.env.QA_PUBLISH_DRY_RUN === '1';
  const findings = JSON.parse(fs.readFileSync(file, 'utf8'));
  const openTitles = dry
    ? []
    : JSON.parse(gh(['issue', 'list', '--label', 'qa-bot', '--state', 'open', '--limit', '200', '--json', 'title'])).map((i) => i.title);
  const issues = plan(findings, runDate, openTitles);
  if (issues.length === 0) {
    console.log('No new actionable bugs to publish.');
    return;
  }
  if (!dry) gh(['label', 'create', 'qa-bot', '--color', '0E8A16', '--description', 'Automated QA & UX/UI audit', '--force'], { stdio: 'ignore' });
  for (const issue of issues) {
    if (dry) {
      console.log(`would create: ${issue.title}`);
      continue;
    }
    try {
      gh(['issue', 'create', '--title', issue.title, '--body', issue.body, '--label', 'qa-bot,bug'], { stdio: 'inherit' });
    } catch (err) {
      console.warn(`Failed to create issue "${issue.title}": ${err.message}`);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
