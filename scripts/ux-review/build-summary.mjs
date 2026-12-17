#!/usr/bin/env node
/**
 * UX review: turn the per-shot records that tests/e2e/ux-review.spec.ts writes (<dir>/records/*.json) into the summary the
 * comment job reads, validated with the same closed schema before it is uploaded.
 *
 *   node scripts/ux-review/build-summary.mjs <dir> <out.json>
 *
 * Environment: UX_REVIEW_VIEWS (the views the run was asked for), HEAD_SHA (the pull request head), ARTIFACT_ID (the full
 * artifact, optional). A shot without a record (a test that failed to open its page) counts as missing from `shots`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { IMPACTS, MAX_RULES, SCHEMA, THEMES, WIDTHS, validateSummary } from './summary-schema.mjs';
import { MAP_FILE, loadMap } from './views.mjs';

const RANK = Object.fromEntries(IMPACTS.map((k, i) => [k, i]));

/** Build the summary from parsed records. Records that do not fit are ignored, never repaired. */
export function buildSummary({ records, views, headSha, artifactId }) {
  const out = views.map((view) => {
    const mine = records.filter((r) => r && r.view === view && WIDTHS.includes(r.width) && THEMES.includes(r.theme));
    const byShot = new Map(mine.map((r) => [`${r.width}-${r.theme}`, r]));
    const shots = [...byShot.values()];
    const rules = new Map();
    for (const r of shots) {
      const ids = new Set();
      for (const a of Array.isArray(r.axe) ? r.axe : []) {
        if (!a || typeof a.id !== 'string' || ids.has(a.id)) continue;
        ids.add(a.id);
        const impact = IMPACTS.includes(a.impact) ? a.impact : 'minor';
        const prev = rules.get(a.id);
        if (prev) {
          prev.shots += 1;
          if (RANK[impact] < RANK[prev.impact]) prev.impact = impact;
        } else rules.set(a.id, { id: a.id, impact, shots: 1 });
      }
    }
    const all = [...rules.values()].sort((a, b) => RANK[a.impact] - RANK[b.impact] || b.shots - a.shots || a.id.localeCompare(b.id));
    const axe = Object.fromEntries(IMPACTS.map((k) => [k, all.filter((r) => r.impact === k).length]));
    const diffs = shots
      .filter((r) => r.visual?.status === 'diff')
      .map((r) => ({ width: r.width, theme: r.theme, ratio: r.visual.ratio }));
    const compared = shots.filter((r) => r.visual?.status === 'diff' || r.visual?.status === 'match').length;
    return {
      view,
      shots: shots.length,
      axe,
      rules: all.slice(0, MAX_RULES),
      visual: { compared, diff: diffs.length, missing: shots.length - compared },
      diffs,
    };
  });
  return {
    schema: SCHEMA,
    headSha,
    fallback: false,
    artifactId: artifactId ?? null,
    expectedShots: views.length * WIDTHS.length * THEMES.length,
    views: out,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [dir, outFile] = process.argv.slice(2);
    if (!dir || !outFile) throw new Error('usage: build-summary.mjs <dir> <out.json>');
    const map = loadMap(JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')));
    const views = (process.env.UX_REVIEW_VIEWS ?? '').split(',').filter(Boolean);
    const recDir = path.join(dir, 'records');
    const records = fs.existsSync(recDir)
      ? fs.readdirSync(recDir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(recDir, f), 'utf8')))
      : [];
    const artifactId = /^\d{1,15}$/.test(process.env.ARTIFACT_ID ?? '') ? Number(process.env.ARTIFACT_ID) : null;
    const summary = buildSummary({ records, views, headSha: process.env.HEAD_SHA ?? '', artifactId });
    summary.fallback = process.env.UX_REVIEW_FALLBACK === 'true';
    validateSummary(summary, map.views);
    fs.writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(`ux-review summary: ${summary.views.length} view(s), ${records.length} record(s).`);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
