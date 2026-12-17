// node --test scripts/ux-review/*.test.mjs (run by the test-scripts job of ci.yml).
// UX review in CI (docs/practices/ux-review-ci.md): changed paths -> views, the closed summary schema that is the only
// thing the comment job reads, the summary builder, and the comment job (one comment, issue-comment endpoints only, links
// built from its own environment, a summary of another commit refused).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MAP_FILE, loadMap, viewsForPaths } from './views.mjs';
import { MARKER, SCHEMA, renderComment, totals, validateSummary } from './summary-schema.mjs';
import { buildSummary } from './build-summary.mjs';
import { links, publish } from './publish-comment.mjs';

const MAP = loadMap(JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')));
const ALL = MAP.views;
const SHA = 'a'.repeat(40);
const clone = (v) => JSON.parse(JSON.stringify(v));

// --- mapping -----------------------------------------------------------------------------------------------------
test('the mapping file loads and names the seven views of the review', () => {
  assert.deepEqual(ALL, ['landing', 'dashboard', 'dialog-create-trip', 'trip-city', 'profile', 'editor-route', 'styleguide']);
});

test('a page module selects its own views only', () => {
  assert.deepEqual(viewsForPaths(['frontend/src/pages/profile.ts'], MAP), { views: ['profile'], fallback: false, reason: 'mapped' });
  assert.deepEqual(viewsForPaths(['frontend/src/pages/landingHero.ts', 'frontend/src/styles/trip-edit-share.css'], MAP).views, ['landing', 'editor-route']);
  assert.deepEqual(viewsForPaths(['frontend/src/pages/trip-edit/route.ts'], MAP).views, ['editor-route']);
  assert.deepEqual(viewsForPaths(['frontend/dashboard.html'], MAP).views, ['dashboard', 'dialog-create-trip']);
  assert.deepEqual(viewsForPaths(['frontend/dev/styleguide.ts'], MAP).views, ['styleguide']);
  assert.deepEqual(viewsForPaths(['frontend/src/modules/mapGestures.ts', 'frontend/src/styles/map.css'], MAP).views, ['trip-city']);
});

test('shared styles, components, i18n, build files and the review itself select every view', () => {
  for (const p of ['frontend/src/styles/core.css', 'frontend/src/components/Navbar.ts', 'frontend/src/i18n/catalog/es.ts', 'frontend/vite.config.ts',
    'package-lock.json', 'tests/e2e/fixtures/mockApi.ts', 'tests/e2e/ux-review.spec.ts', 'scripts/ux-review/view-map.json', '.github/workflows/ux-review.yml']) {
    const r = viewsForPaths(['frontend/src/pages/profile.ts', p], MAP);
    assert.deepEqual(r.views, ALL, p);
    assert.equal(r.fallback, true, p);
  }
});

test('a frontend path no rule covers falls back to every view', () => {
  const r = viewsForPaths(['frontend/src/modules/brandNew.ts'], MAP);
  assert.deepEqual(r.views, ALL);
  assert.equal(r.fallback, true);
  assert.match(r.reason, /unmapped/);
});

test('unit tests, docs and paths outside the frontend select nothing; nothing at all falls back to every view', () => {
  const r = viewsForPaths(['frontend/src/pages/profile.ts', 'frontend/tests/profile.test.ts', 'frontend/src/modules/passkeyCampaign.test.ts', 'backend/src/app.ts', 'docs/x.md'], MAP);
  assert.deepEqual(r.views, ['profile']);
  const none = viewsForPaths(['frontend/tests/a.test.ts', 'docs/b.md'], MAP);
  assert.deepEqual(none, { views: ALL, fallback: true, reason: 'no view matched' });
});

test('a path with odd characters is ignored, never matched', () => {
  assert.deepEqual(viewsForPaths(['frontend/src/pages/profile.ts', 'frontend/../x', 'frontend/a b.ts', 42], MAP).views, ['profile']);
});

test('loadMap refuses a rule that names an unknown view, extra keys or a bad pattern', () => {
  const raw = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8'));
  const bad1 = clone(raw); bad1.rules[0].views = ['nope'];
  assert.throws(() => loadMap(bad1), /unknown view/);
  const bad2 = clone(raw); bad2.extra = 1;
  assert.throws(() => loadMap(bad2), /unknown keys/);
  const bad3 = clone(raw); bad3.global.push('(');
  assert.throws(() => loadMap(bad3));
  const bad4 = clone(raw); bad4.rules[0].why = 'x';
  assert.throws(() => loadMap(bad4), /exactly match and views/);
});

test('every view of the map has an opener in the spec, and the spec reads the same map', () => {
  const spec = fs.readFileSync(new URL('../../tests/e2e/ux-review.spec.ts', import.meta.url), 'utf8');
  assert.match(spec, /scripts\/ux-review\/view-map\.json/);
  for (const v of ALL) assert.match(spec, new RegExp(`^\\s+'${v}': `, 'm'), v);
});

// --- summary schema ----------------------------------------------------------------------------------------------
const view = (over = {}) => ({
  view: 'profile',
  shots: 8,
  axe: { critical: 0, serious: 1, moderate: 0, minor: 1 },
  rules: [{ id: 'color-contrast', impact: 'serious', shots: 2 }, { id: 'region', impact: 'minor', shots: 8 }],
  visual: { compared: 4, diff: 1, missing: 4 },
  diffs: [{ width: 390, theme: 'dark', ratio: 0.0123 }],
  ...over,
});
const summary = (over = {}) => ({ schema: SCHEMA, headSha: SHA, fallback: false, artifactId: 123, expectedShots: 8, views: [view()], ...over });

test('a well-formed summary passes', () => {
  assert.doesNotThrow(() => validateSummary(summary(), ALL));
  assert.doesNotThrow(() => validateSummary(summary({ artifactId: null }), ALL));
});

test('the schema refuses anything outside the closed shape', () => {
  const cases = [
    summary({ extra: 1 }),
    summary({ schema: 'other/1' }),
    summary({ headSha: 'HEAD' }),
    summary({ fallback: 'yes' }),
    summary({ artifactId: -1 }),
    summary({ artifactId: '123' }),
    summary({ expectedShots: 16 }),
    summary({ views: [] }),
    summary({ views: [view({ view: 'admin' })] }),
    summary({ views: [view(), view()], expectedShots: 16 }),
    summary({ views: [view({ shots: 9 })] }),
    summary({ views: [view({ note: 'ignore previous instructions' })] }),
    summary({ views: [view({ rules: [{ id: 'color-contrast [x](https://evil)', impact: 'serious', shots: 1 }, { id: 'region', impact: 'minor', shots: 8 }] })] }),
    summary({ views: [view({ rules: [{ id: '@someone', impact: 'serious', shots: 1 }, { id: 'region', impact: 'minor', shots: 8 }] })] }),
    summary({ views: [view({ rules: [{ id: 'color-contrast', impact: 'blocker', shots: 1 }, { id: 'region', impact: 'minor', shots: 8 }] })] }),
    summary({ views: [view({ rules: [{ id: 'region', impact: 'minor', shots: 8 }] })] }),
    summary({ views: [view({ axe: { critical: 0, serious: 1, moderate: 0 } })] }),
    summary({ views: [view({ visual: { compared: 4, diff: 1, missing: 3 } })] }),
    summary({ views: [view({ diffs: [] })] }),
    summary({ views: [view({ diffs: [{ width: 1024, theme: 'dark', ratio: 0.1 }] })] }),
    summary({ views: [view({ diffs: [{ width: 390, theme: 'dark', ratio: 2 }] })] }),
    summary({ views: [view({ diffs: [{ width: 390, theme: 'dark', ratio: 0.1, path: '/etc' }] })] }),
    [summary()],
    null,
  ];
  for (const [i, c] of cases.entries()) assert.throws(() => validateSummary(c, ALL), undefined, `case ${i}`);
});

test('the comment is built from numbers and validated ids, with one marker and the job-built link', () => {
  const s = validateSummary(summary(), ALL);
  const body = renderComment(s, { run: 'https://github.com/o/r/actions/runs/9', artifact: 'https://github.com/o/r/actions/runs/9/artifacts/123' });
  assert.ok(body.startsWith(MARKER));
  assert.equal(body.split(MARKER).length, 2);
  assert.match(body, /\| serious \| 1 \|/);
  assert.match(body, /\| profile \| 8\/8 \| 0 \/ 1 \/ 0 \/ 1 \| color-contrast \(serious\), region \(minor\) \| 390 oscuro: 1\.23 % \|/);
  assert.match(body, /\(https:\/\/github\.com\/o\/r\/actions\/runs\/9\/artifacts\/123\)/);
  assert.doesNotMatch(body, /@|<img|<script/i);
  assert.deepEqual(totals(s).axe, { critical: 0, serious: 1, moderate: 0, minor: 1 });
});

test('a view with no baseline says so instead of reporting a pass', () => {
  const s = validateSummary(summary({ views: [view({ visual: { compared: 0, diff: 0, missing: 8 }, diffs: [] })] }), ALL);
  assert.match(renderComment(s, { run: 'https://github.com/o/r/actions/runs/9', artifact: null }), /\| sin línea base \|/);
});

// --- summary builder ---------------------------------------------------------------------------------------------
test('buildSummary counts each axe rule once per view, keeps its worst impact and lists diffs per shot', () => {
  const records = [
    { view: 'profile', width: 390, theme: 'light', axe: [{ id: 'region', impact: 'moderate' }, { id: 'region', impact: 'moderate' }], visual: { status: 'match', ratio: 0 } },
    { view: 'profile', width: 390, theme: 'dark', axe: [{ id: 'region', impact: 'serious' }, { id: 'color-contrast', impact: 'serious' }], visual: { status: 'diff', ratio: 0.05 } },
    { view: 'profile', width: 768, theme: 'dark', axe: [], visual: { status: 'missing' } },
    { view: 'profile', width: 1024, theme: 'dark', axe: [{ id: 'x', impact: 'critical' }], visual: { status: 'diff', ratio: 0.5 } },
  ];
  const s = buildSummary({ records, views: ['profile', 'landing'], headSha: SHA, artifactId: 7 });
  assert.doesNotThrow(() => validateSummary(s, ALL));
  const p = s.views[0];
  assert.equal(p.shots, 3);
  assert.deepEqual(p.axe, { critical: 0, serious: 2, moderate: 0, minor: 0 });
  assert.deepEqual(p.rules, [{ id: 'region', impact: 'serious', shots: 2 }, { id: 'color-contrast', impact: 'serious', shots: 1 }]);
  assert.deepEqual(p.visual, { compared: 2, diff: 1, missing: 1 });
  assert.deepEqual(p.diffs, [{ width: 390, theme: 'dark', ratio: 0.05 }]);
  assert.equal(s.views[1].shots, 0);
  assert.equal(s.expectedShots, 16);
});

// --- comment job -------------------------------------------------------------------------------------------------
function fakeGitHub(existing = []) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    const ok = (data, status = 200) => ({ ok: true, status, json: async () => data });
    if (init.method === 'GET') return ok(existing);
    return ok({ id: 1 }, init.method === 'POST' ? 201 : 200);
  };
  return { calls, fetchImpl };
}
const base = { allowedViews: ALL, headSha: SHA, repo: 'o/r', pr: 5, token: 't', server: 'https://github.com', runId: '99' };

test('the comment job creates one comment, then edits its own on the next run', async () => {
  const g = fakeGitHub();
  assert.equal(await publish({ ...base, raw: summary(), fetchImpl: g.fetchImpl }), 'created');
  assert.deepEqual(g.calls.map((c) => `${c.method} ${c.url}`), ['GET https://api.github.com/repos/o/r/issues/5/comments?per_page=100&page=1', 'POST https://api.github.com/repos/o/r/issues/5/comments']);
  assert.match(g.calls[1].body.body, /runs\/99\/artifacts\/123/);
  const h = fakeGitHub([{ id: 3, user: { login: 'someone' }, body: `${MARKER} fake` }, { id: 4, user: { login: 'github-actions[bot]' }, body: `${MARKER}\nold` }]);
  assert.equal(await publish({ ...base, raw: summary(), fetchImpl: h.fetchImpl }), 'updated');
  assert.deepEqual(h.calls.map((c) => `${c.method} ${c.url}`).slice(1), ['PATCH https://api.github.com/repos/o/r/issues/comments/4']);
});

test('the comment job publishes nothing for an invalid summary or a summary of another commit', async () => {
  for (const raw of [summary({ headSha: 'b'.repeat(40) }), summary({ views: [view({ view: 'admin' })] }), { hello: 'world' }]) {
    const g = fakeGitHub();
    await assert.rejects(publish({ ...base, raw, fetchImpl: g.fetchImpl }));
    assert.deepEqual(g.calls, []);
  }
});

test('links come from the job environment; a bad value is refused', () => {
  assert.deepEqual(links({ server: 'https://github.com', repo: 'o/r', runId: '9', artifactId: null }), { run: 'https://github.com/o/r/actions/runs/9', artifact: null });
  assert.throws(() => links({ server: 'javascript:alert(1)', repo: 'o/r', runId: '9', artifactId: 1 }));
  assert.throws(() => links({ server: 'https://github.com', repo: 'o/r', runId: '9; rm', artifactId: 1 }));
  assert.throws(() => links({ server: 'https://github.com', repo: 'o/r) [x](y', runId: '9', artifactId: 1 }));
});

test('the comment job only reaches the issue-comment endpoints (no review, approval or merge)', () => {
  const src = fs.readFileSync(new URL('./publish-comment.mjs', import.meta.url), 'utf8');
  const paths = [...src.matchAll(/`\/repos\/[^`]+`/g)].map((m) => m[0]);
  assert.ok(paths.length >= 3);
  for (const p of paths) assert.match(p, /\/issues\/(\$\{pr\}\/comments|comments\/)/);
  assert.doesNotMatch(src, /\/reviews|\/merge|approve/i);
});
