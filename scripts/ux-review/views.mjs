#!/usr/bin/env node
/**
 * UX review (docs/practices/ux-review-ci.md): which views a pull request touches, from its changed paths and the mapping
 * file scripts/ux-review/view-map.json. Runs in the job without write permission, before the screenshots.
 *
 *   node scripts/ux-review/views.mjs <changed-paths.txt>      prints `views=a,b,c` and `fallback=true|false` (GITHUB_OUTPUT)
 *
 * Order of the checks, per path: `ignore` (unit tests, docs, demo pages: no view), then `global` (shared styles, components,
 * i18n, build, the review itself: every view), then the `rules` (named views), then the fallback: a frontend/ path that no rule
 * covers selects every view. Paths outside frontend/ that match nothing select nothing. When nothing is selected at all (the
 * workflow's path filter let the run start, so something UI-related changed), every view is taken: the safe answer.
 *
 * No dependencies: plain Node, like the other CI scripts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MAP_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'view-map.json');
const VIEW_RE = /^[a-z][a-z0-9-]{0,39}$/;
const PATH_RE = /^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function regexList(list, where) {
  if (!Array.isArray(list)) throw new Error(`view map: ${where} must be a list`);
  return list.map((src) => {
    if (typeof src !== 'string' || src.length === 0) throw new Error(`view map: ${where} holds a pattern that is not a string`);
    return new RegExp(src);
  });
}

/** Validate the parsed mapping file; throws on anything unexpected (a typo must not silently select nothing). */
export function loadMap(raw) {
  if (!isPlainObject(raw)) throw new Error('view map: not an object');
  const extra = Object.keys(raw).filter((k) => !['comment', 'views', 'global', 'ignore', 'rules'].includes(k));
  if (extra.length) throw new Error(`view map: unknown keys ${extra.join(', ')}`);
  const views = raw.views;
  if (!Array.isArray(views) || views.length === 0 || views.some((v) => typeof v !== 'string' || !VIEW_RE.test(v))) {
    throw new Error('view map: views must be a non-empty list of view ids');
  }
  if (new Set(views).size !== views.length) throw new Error('view map: duplicate view id');
  if (!Array.isArray(raw.rules)) throw new Error('view map: rules must be a list');
  const rules = raw.rules.map((r, i) => {
    if (!isPlainObject(r) || Object.keys(r).sort().join() !== 'match,views') throw new Error(`view map: rule ${i} must have exactly match and views`);
    if (!Array.isArray(r.views) || r.views.length === 0) throw new Error(`view map: rule ${i} names no view`);
    for (const v of r.views) if (!views.includes(v)) throw new Error(`view map: rule ${i} names an unknown view ${String(v)}`);
    return { re: regexList([r.match], `rule ${i}`)[0], views: [...r.views] };
  });
  return { views: [...views], global: regexList(raw.global, 'global'), ignore: regexList(raw.ignore, 'ignore'), rules };
}

/**
 * The views a set of changed paths touches. Returns the ids in the order of the map, `fallback` true when every view was
 * taken because of a global path, an unmapped frontend path or an empty selection, and `reason` for the log.
 */
export function viewsForPaths(paths, map) {
  const picked = new Set();
  let reason = '';
  for (const p of paths) {
    if (typeof p !== 'string' || !PATH_RE.test(p) || p.split('/').includes('..')) continue;
    if (map.ignore.some((re) => re.test(p))) continue;
    if (map.global.some((re) => re.test(p))) { reason = `global path ${p}`; break; }
    const hits = map.rules.filter((r) => r.re.test(p));
    if (hits.length) { for (const h of hits) for (const v of h.views) picked.add(v); continue; }
    if (p.startsWith('frontend/')) { reason = `unmapped frontend path ${p}`; break; }
  }
  if (!reason && picked.size === 0) reason = 'no view matched';
  if (reason) return { views: [...map.views], fallback: true, reason };
  return { views: map.views.filter((v) => picked.has(v)), fallback: false, reason: 'mapped' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const file = process.argv[2];
    if (!file) throw new Error('usage: views.mjs <changed-paths.txt>');
    const map = loadMap(JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')));
    const paths = fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean);
    const r = viewsForPaths(paths, map);
    console.error(`ux-review: ${r.views.length} view(s), ${r.reason}`);
    process.stdout.write(`views=${r.views.join(',')}\nfallback=${r.fallback}\n`);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
