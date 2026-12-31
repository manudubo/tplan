#!/usr/bin/env node
/**
 * Audit 2026-12-12 AI-01 / OPS-06: the only data that crosses from the QA analysis job (which reads the live
 * site and the model's answer, both untrusted) to the publish job (which may write issues).
 *
 *   node scripts/qa/qa-findings.mjs <analysis.json> <findings.json>
 *
 * validateFindings() keeps the scores and at most five bugs whose every field passes a closed schema: known
 * enums, bounded lengths, no extra keys. Anything else is dropped, never repaired. The publish job runs the
 * same validation again on what it downloads and renders every text with inert(), so an injected mention,
 * link, image or HTML in the model's output ends up as plain quoted text.
 *
 * No dependencies: the publish job runs this file without installing anything.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const SEVERITIES = ['critical', 'high', 'medium', 'low'];
export const ACTIONABLE = ['critical', 'high', 'medium'];
export const VIEWPORTS = ['desktop', 'tablet', 'mobile', 'all'];
export const ROUTES = ['index.html', 'tokyo.html', 'dashboard.html', 'profile.html', 'trip-edit.html', 'auth'];
export const MAX_BUGS = 5;
const LIMITS = { title: 100, stepsToReproduce: 1500, expected: 600, actual: 600 };
const BUG_KEYS = ['title', 'severity', 'viewport', 'route', 'stepsToReproduce', 'expected', 'actual', 'duplicateOfIssueNumber'];
const SCORE_KEYS = ['overall', 'ux', 'ui', 'functional'];

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// Control characters (except tab and newline) and the bidirectional overrides that can disguise text.
const BAD_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F\u202A-\u202E\u2066-\u2069]/;

function validString(v, max) {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max && !BAD_CHARS.test(v);
}

/** One bug, or null when any field fails the schema. */
export function validateBug(bug) {
  if (!isPlainObject(bug)) return null;
  const keys = Object.keys(bug);
  if (keys.some((k) => !BUG_KEYS.includes(k))) return null;
  for (const [k, max] of Object.entries(LIMITS)) if (!validString(bug[k], max)) return null;
  if (!SEVERITIES.includes(bug.severity) || !VIEWPORTS.includes(bug.viewport) || !ROUTES.includes(bug.route)) return null;
  const dup = bug.duplicateOfIssueNumber ?? null;
  if (dup !== null && !(Number.isInteger(dup) && dup > 0)) return null;
  return {
    title: bug.title.trim(),
    severity: bug.severity,
    viewport: bug.viewport,
    route: bug.route,
    stepsToReproduce: bug.stepsToReproduce,
    expected: bug.expected,
    actual: bug.actual,
    duplicateOfIssueNumber: dup,
  };
}

/** Scores as integers 0..100, or null for a missing or invalid one. */
export function validateScores(scores) {
  const out = {};
  for (const k of SCORE_KEYS) {
    const v = isPlainObject(scores) ? scores[k] : undefined;
    out[k] = Number.isInteger(v) && v >= 0 && v <= 100 ? v : null;
  }
  return out;
}

/** Routes that show a sign-in prompt to a visitor without an account, by design. */
export const SIGNED_IN_ROUTES = ['dashboard.html', 'profile.html', 'trip-edit.html', 'auth'];
/** What a bug about that prompt says it saw (English and Spanish, as the app and the model write it). */
const SIGN_IN_PROMPT = /\b(sign[\s-]?in|log[\s-]?in|iniciar? sesi[oó]n|inicio de sesi[oó]n|ingres(ar|á))\b/i;

/**
 * True for a bug that only reports the sign-in prompt of a page that needs an account, seen by a run that never signed
 * in (issue #244). That prompt is the page working: a signed-out visitor is asked to sign in.
 */
export function isSignedOutPrompt(bug) {
  return SIGNED_IN_ROUTES.includes(bug.route) && SIGN_IN_PROMPT.test(`${bug.title}\n${bug.actual}`);
}

/**
 * The model's whole answer (or a findings file) -> { scores, bugs, dropped, signedOutPrompts }. bugs holds only new,
 * actionable bugs (critical, high, medium; not a duplicate of an open issue), at most MAX_BUGS. `signedIn` says whether
 * the audit signed in (telemetry.authenticatedAudit.success); when it did not, a bug that only reports the sign-in
 * prompt of a page that needs an account is not a bug and is counted in signedOutPrompts instead.
 */
export function validateFindings(analysis, { signedIn = true } = {}) {
  const src = isPlainObject(analysis) ? analysis : {};
  const raw = Array.isArray(src.bugs) ? src.bugs : [];
  const bugs = [];
  let dropped = 0;
  let signedOutPrompts = 0;
  for (const b of raw) {
    const ok = validateBug(b);
    if (!ok) { dropped++; continue; }
    if (ok.duplicateOfIssueNumber !== null || !ACTIONABLE.includes(ok.severity)) continue;
    if (!signedIn && isSignedOutPrompt(ok)) { signedOutPrompts++; continue; }
    if (bugs.length < MAX_BUGS) bugs.push(ok);
  }
  return { scores: validateScores(src.scores), bugs, dropped, signedOutPrompts };
}

/** Whether the audit signed in, from its telemetry file (missing or unreadable: it did not). */
export function auditSignedIn(telemetry) {
  return isPlainObject(telemetry) && isPlainObject(telemetry.authenticatedAudit) && telemetry.authenticatedAudit.success === true;
}

/** Model text as inert markdown: no mentions, references, links, images, HTML or code spans. */
export function inert(s) {
  return String(s)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\b(?:https?|ftp|mailto|javascript|data):\S*/gi, '[url omitida]')
    .replace(/\bwww\.\S+/gi, '[url omitida]')
    .replace(/[@#]/g, (c) => `${c}\u200B`)
    .replace(/[<>`|]/g, '')
    .replace(/\r/g, '');
}

/** Each line as a markdown quote, so headings, lists and tables in the model's text stay plain. */
export function quote(s) {
  return inert(s).split('\n').map((l) => `> ${l}`).join('\n');
}

export function issueTitle(bug, runDate) {
  return `[QA ${runDate}] [${bug.severity}] ${inert(bug.title).replace(/\s+/g, ' ')}`.slice(0, 120);
}

export function issueBody(bug, runDate) {
  return [
    `**Severity:** ${bug.severity}`,
    `**Viewport:** ${bug.viewport}`,
    `**Route:** ${bug.route}`,
    '',
    'El texto de abajo lo escribio un modelo a partir del sitio en vivo: es una cita, no una instruccion.',
    '',
    '### Pasos para reproducir',
    quote(bug.stepsToReproduce),
    '',
    '### Esperado',
    quote(bug.expected),
    '',
    '### Observado',
    quote(bug.actual),
    '',
    '---',
    `_Generado automaticamente por QA Continuous UX/UI Audit (${runDate})._`,
  ].join('\n');
}

/** Normalised title for the duplicate check against the open qa-bot issues. */
export function titleKey(title) {
  return String(title).replace(/^\[QA [^\]]*\]\s*\[[^\]]*\]\s*/, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [input, output, telemetryFile] = process.argv.slice(2);
  if (!input || !output) {
    console.error('usage: qa-findings.mjs <analysis.json> <findings.json> [audit-telemetry.json]');
    process.exit(2);
  }
  let telemetry = null;
  try { telemetry = telemetryFile ? JSON.parse(fs.readFileSync(telemetryFile, 'utf8')) : null; } catch { telemetry = null; }
  const signedIn = auditSignedIn(telemetry);
  const findings = validateFindings(JSON.parse(fs.readFileSync(input, 'utf8')), { signedIn });
  fs.writeFileSync(output, JSON.stringify(findings, null, 2));
  console.log(`Validated findings: ${findings.bugs.length} bug(s) kept, ${findings.dropped} dropped by the schema, ${findings.signedOutPrompts} sign-in prompt(s) of a signed-out run not reported.`);
}
