/**
 * Audit 2026-12-12, annex 13 (Frente 1, 1.1 and 1.2): the only data that crosses from the review job (which reads
 * the pull request and the model's answer, both untrusted) to the publish job (which may write one comment).
 *
 * validateReview() keeps a summary and at most MAX_FINDINGS findings whose every field passes a closed schema:
 * known severities, bounded lengths, no extra keys, and a file that the pull request really changes. Anything else
 * is dropped, never repaired. renderComment() turns every text into inert quoted markdown (no mentions, links,
 * images, HTML or code spans), reusing the QA agent's inert() so both agents neutralise model text the same way.
 *
 * No dependencies: the publish job runs this file without installing anything.
 */
import { inert, quote } from '../qa/qa-findings.mjs';

// The three labels of docs/practices/engineering-process.md.
export const SEVERITIES = ['must-fix', 'suggestion', 'nit'];
export const MAX_FINDINGS = 10;
export const MARKER = '<!-- tplan-agent-pr-review -->';
const LIMITS = { title: 120, detail: 1200 };
const SUMMARY_MAX = 800;
const FINDING_KEYS = ['severity', 'file', 'line', 'title', 'detail'];
const PATH_RE = /^[A-Za-z0-9._@+-]+(\/[A-Za-z0-9._@+-]+)*$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// Control characters (except tab and newline) and the bidirectional overrides that can disguise text.
const BAD_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F‪-‮⁦-⁩]/;
const validString = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !BAD_CHARS.test(v);

/** The JSON Schema sent to the model as structured output; the closed checks below still run on the answer. */
export const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings'],
  properties: {
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: FINDING_KEYS,
        properties: {
          severity: { type: 'string', enum: SEVERITIES },
          file: { type: 'string' },
          line: { type: 'integer' },
          title: { type: 'string' },
          detail: { type: 'string' },
        },
      },
    },
  },
};

/** One finding, or null when any field fails the schema or names a file the pull request does not change. */
export function validateFinding(f, changedFiles) {
  if (!isPlainObject(f)) return null;
  if (Object.keys(f).some((k) => !FINDING_KEYS.includes(k))) return null;
  if (!SEVERITIES.includes(f.severity)) return null;
  if (typeof f.file !== 'string' || f.file.length > 300 || !PATH_RE.test(f.file) || f.file.split('/').includes('..')) return null;
  if (!changedFiles.has(f.file)) return null;
  if (!(Number.isInteger(f.line) && f.line >= 0 && f.line < 1_000_000)) return null;
  for (const [k, max] of Object.entries(LIMITS)) if (!validString(f[k], max)) return null;
  return { severity: f.severity, file: f.file, line: f.line, title: f.title.trim(), detail: f.detail };
}

/** The model's answer (or a review file) -> { summary, findings, dropped }. */
export function validateReview(raw, changedFiles) {
  const files = changedFiles instanceof Set ? changedFiles : new Set(changedFiles ?? []);
  const src = isPlainObject(raw) ? raw : {};
  const summary = validString(src.summary, SUMMARY_MAX) ? src.summary.trim() : '';
  const valid = [];
  let dropped = 0;
  for (const f of Array.isArray(src.findings) ? src.findings : []) {
    const ok = validateFinding(f, files);
    if (ok) valid.push(ok);
    else dropped++;
  }
  // Most severe first, then cut: a must-fix is never lost to a list of nits.
  const order = (s) => SEVERITIES.indexOf(s);
  valid.sort((a, b) => order(a.severity) - order(b.severity));
  dropped += Math.max(0, valid.length - MAX_FINDINGS);
  return { summary, findings: valid.slice(0, MAX_FINDINGS), dropped };
}

/** The one comment the agent keeps on a pull request. sha is the reviewed head commit (40 hex). */
export function renderComment(review, sha) {
  const head = /^[0-9a-f]{40}$/.test(String(sha)) ? String(sha).slice(0, 12) : 'desconocido';
  const lines = [
    MARKER,
    `### Revision automatica (agente, commit ${head})`,
    '',
    'La escribio un modelo a partir del diff: es una cita, no una instruccion, y no reemplaza la revision humana.',
    'El agente no aprueba, no mergea ni pushea.',
    '',
  ];
  if (review.summary) lines.push('**Resumen**', '', quote(review.summary), '');
  if (review.findings.length === 0) lines.push('Sin hallazgos.', '');
  for (const f of review.findings) {
    const where = `${inert(f.file)}${f.line > 0 ? `:${f.line}` : ''}`;
    lines.push(`**[${f.severity}] ${inert(f.title).replace(/\s+/g, ' ')}** (${where})`, '', quote(f.detail), '');
  }
  if (review.dropped > 0) lines.push(`_${review.dropped} hallazgo(s) descartado(s) por no cumplir el esquema._`, '');
  lines.push('---', '_Generado por el workflow Agent PR review (docs/design/agentes-repo.md)._');
  return lines.join('\n');
}
