/**
 * UX review (docs/practices/ux-review-ci.md): the only data that crosses from the job that builds and photographs the pull
 * request (untrusted: it runs the pull request's code) to the job that may write one comment.
 *
 * validateSummary() accepts exactly one shape: closed keys, known views, widths, themes and axe impacts, bounded numbers and
 * rule ids of the form axe uses. Anything else throws: the comment job publishes nothing rather than repair a summary.
 * renderComment() builds the comment from the validated numbers and ids only, so no text from the run reaches the comment.
 *
 * No dependencies: the comment job runs this file without installing anything.
 */
export const SCHEMA = 'tplan-ux-review/1';
export const WIDTHS = [390, 768, 1280, 1920];
export const THEMES = ['light', 'dark'];
export const IMPACTS = ['critical', 'serious', 'moderate', 'minor'];
export const MAX_RULES = 20;
export const MARKER = '<!-- tplan-ux-review -->';
const SHOTS_PER_VIEW = WIDTHS.length * THEMES.length;
const RULE_RE = /^[a-z0-9][a-z0-9-]{0,59}$/;
const SHA_RE = /^[0-9a-f]{40}$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isCount = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;

function keysExactly(obj, keys, where) {
  if (!isPlainObject(obj)) throw new Error(`${where}: not an object`);
  const got = Object.keys(obj).sort();
  const want = [...keys].sort();
  if (got.length !== want.length || got.some((k, i) => k !== want[i])) throw new Error(`${where}: keys must be exactly ${want.join(', ')}`);
}

function validateView(v, i, allowedViews) {
  const where = `views[${i}]`;
  keysExactly(v, ['view', 'shots', 'axe', 'rules', 'visual', 'diffs'], where);
  if (!allowedViews.includes(v.view)) throw new Error(`${where}: unknown view`);
  if (!isCount(v.shots, SHOTS_PER_VIEW)) throw new Error(`${where}: shots out of range`);
  keysExactly(v.axe, IMPACTS, `${where}.axe`);
  for (const k of IMPACTS) if (!isCount(v.axe[k], 500)) throw new Error(`${where}.axe.${k}: not a count`);
  if (!Array.isArray(v.rules) || v.rules.length > MAX_RULES) throw new Error(`${where}.rules: not a list of at most ${MAX_RULES}`);
  const seen = new Set();
  for (const [j, r] of v.rules.entries()) {
    keysExactly(r, ['id', 'impact', 'shots'], `${where}.rules[${j}]`);
    if (typeof r.id !== 'string' || !RULE_RE.test(r.id)) throw new Error(`${where}.rules[${j}]: bad rule id`);
    if (!IMPACTS.includes(r.impact)) throw new Error(`${where}.rules[${j}]: bad impact`);
    if (!isCount(r.shots, SHOTS_PER_VIEW) || r.shots === 0) throw new Error(`${where}.rules[${j}]: bad shot count`);
    if (seen.has(r.id)) throw new Error(`${where}.rules[${j}]: duplicate rule`);
    seen.add(r.id);
  }
  for (const k of IMPACTS) {
    if (v.rules.filter((r) => r.impact === k).length > v.axe[k]) throw new Error(`${where}: more ${k} rules listed than counted`);
  }
  if (v.rules.length < Math.min(MAX_RULES, IMPACTS.reduce((n, k) => n + v.axe[k], 0))) throw new Error(`${where}: rules missing from the list`);
  keysExactly(v.visual, ['compared', 'diff', 'missing'], `${where}.visual`);
  for (const k of ['compared', 'diff', 'missing']) if (!isCount(v.visual[k], SHOTS_PER_VIEW)) throw new Error(`${where}.visual.${k}: not a count`);
  if (v.visual.diff > v.visual.compared) throw new Error(`${where}.visual: more diffs than comparisons`);
  if (v.visual.compared + v.visual.missing !== v.shots) throw new Error(`${where}.visual: compared and missing must add up to shots`);
  if (!Array.isArray(v.diffs) || v.diffs.length !== v.visual.diff) throw new Error(`${where}.diffs: one entry per diff`);
  const where2 = new Set();
  for (const [j, d] of v.diffs.entries()) {
    keysExactly(d, ['width', 'theme', 'ratio'], `${where}.diffs[${j}]`);
    if (!WIDTHS.includes(d.width) || !THEMES.includes(d.theme)) throw new Error(`${where}.diffs[${j}]: bad width or theme`);
    if (typeof d.ratio !== 'number' || !Number.isFinite(d.ratio) || d.ratio <= 0 || d.ratio > 1) throw new Error(`${where}.diffs[${j}]: bad ratio`);
    const key = `${d.width}-${d.theme}`;
    if (where2.has(key)) throw new Error(`${where}.diffs[${j}]: duplicate`);
    where2.add(key);
  }
}

/**
 * The summary, checked against the closed schema, or an exception. `allowedViews` are the view ids of the mapping file the
 * caller trusts (the comment job reads it from the base commit).
 */
export function validateSummary(raw, allowedViews) {
  keysExactly(raw, ['schema', 'headSha', 'fallback', 'artifactId', 'expectedShots', 'views'], 'summary');
  if (raw.schema !== SCHEMA) throw new Error('summary: unknown schema');
  if (typeof raw.headSha !== 'string' || !SHA_RE.test(raw.headSha)) throw new Error('summary: bad headSha');
  if (typeof raw.fallback !== 'boolean') throw new Error('summary: fallback must be a boolean');
  if (!(raw.artifactId === null || (Number.isInteger(raw.artifactId) && raw.artifactId > 0 && raw.artifactId < 2 ** 53))) {
    throw new Error('summary: bad artifactId');
  }
  if (!Array.isArray(raw.views) || raw.views.length === 0 || raw.views.length > allowedViews.length) throw new Error('summary: bad views');
  raw.views.forEach((v, i) => validateView(v, i, allowedViews));
  const ids = raw.views.map((v) => v.view);
  if (new Set(ids).size !== ids.length) throw new Error('summary: duplicate view');
  if (raw.expectedShots !== raw.views.length * SHOTS_PER_VIEW) throw new Error('summary: expectedShots does not match the views');
  return raw;
}

/** Totals over all views: axe violations by impact (one per rule and view), shots, comparisons. */
export function totals(summary) {
  const axe = Object.fromEntries(IMPACTS.map((k) => [k, summary.views.reduce((n, v) => n + v.axe[k], 0)]));
  const sum = (f) => summary.views.reduce((n, v) => n + f(v), 0);
  return { axe, shots: sum((v) => v.shots), compared: sum((v) => v.visual.compared), diff: sum((v) => v.visual.diff), missing: sum((v) => v.visual.missing) };
}

const pct = (r) => `${(r * 100).toFixed(2)} %`;

/**
 * The comment, in Spanish, from validated numbers and ids only. `links.artifact` and `links.run` are built by the comment job
 * from its own environment, never read from the summary.
 */
export function renderComment(summary, links) {
  const t = totals(summary);
  const lines = [
    MARKER,
    '### Revisión de UX (capturas, axe y líneas base)',
    '',
    `Commit \`${summary.headSha.slice(0, 7)}\`. ${summary.views.length} vista(s)${summary.fallback ? ' (todas: el cambio toca algo compartido o sin mapear)' : ''}, ` +
      `${t.shots} de ${summary.expectedShots} capturas a 390, 768, 1280 y 1920 px, claro y oscuro.`,
    '',
    '| Impacto axe | Violaciones (regla por vista) |',
    '|---|---|',
    ...IMPACTS.map((k) => `| ${k} | ${t.axe[k]} |`),
    '',
    `Líneas base: ${t.compared} capturas comparadas, ${t.diff} con diferencias, ${t.missing} sin línea base (no cuentan como fallo).`,
    '',
    '| Vista | Capturas | axe (critical / serious / moderate / minor) | Reglas | Diferencias visuales |',
    '|---|---|---|---|---|',
    ...summary.views.map((v) => {
      const rules = v.rules.length ? v.rules.map((r) => `${r.id} (${r.impact})`).join(', ') : 'ninguna';
      const diffs = v.diffs.length ? v.diffs.map((d) => `${d.width} ${d.theme === 'dark' ? 'oscuro' : 'claro'}: ${pct(d.ratio)}`).join(', ') : (v.visual.compared ? 'ninguna' : 'sin línea base');
      return `| ${v.view} | ${v.shots}/${WIDTHS.length * THEMES.length} | ${IMPACTS.map((k) => v.axe[k]).join(' / ')} | ${rules} | ${diffs} |`;
    }),
    '',
    links.artifact ? `Capturas, diferencias y reporte: [artifact de esta corrida](${links.artifact}) (se borra a los 3 días).` : `Capturas, diferencias y reporte: en los artifacts de [esta corrida](${links.run}) (se borran a los 3 días).`,
    '',
    '_Solo informa: no aprueba, no bloquea y no es un check requerido. Workflow `ux-review.yml`, docs/practices/ux-review-ci.md._',
  ];
  return lines.join('\n');
}
