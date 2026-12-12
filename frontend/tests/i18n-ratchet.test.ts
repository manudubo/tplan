// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { countHtmlText, countTsLiterals, findHtmlText, findTsLiterals } from './helpers/i18nScan';

/**
 * RATCHET guard for I18N-01 (docs/design/I18N-APP.md, section 5): the number of hard-coded user-visible
 * literals per file can only go down.
 *
 *  - a file whose count GROWS fails: use `t()` / `plural()` from '@/i18n' (or `data-i18n` in an HTML page);
 *  - a file whose count DROPS fails until the allowance in tests/i18n-ratchet.json is lowered, so the gain
 *    is locked in (run `UPDATE_I18N_RATCHET=1 npx vitest run tests/i18n-ratchet.test.ts` to rewrite it);
 *  - a file listed under "migrated" must stay at zero and must still exist.
 * The migration is finished when both allowance tables are empty.
 */

const FRONTEND = resolve(__dirname, '..');
const SRC = join(FRONTEND, 'src');
const ALLOWANCE_FILE = join(__dirname, 'i18n-ratchet.json');

interface Allowance {
  /** Files that were migrated: they must be at zero. Paths are relative to frontend/. */
  migrated: string[];
  /** Hard-coded literals still allowed per TypeScript file. */
  ts: Record<string, number>;
  /** Hard-coded text nodes and text attributes still allowed per HTML page. */
  html: Record<string, number>;
}

const SKIP_DIRS = new Set(['data', 'i18n', 'types']);
const SKIP_FILES = new Set(['src/auth/authMessages.ts']);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return SKIP_DIRS.has(name) ? [] : walk(p);
    return /\.ts$/.test(name) && !/\.(test|d)\.ts$/.test(name) ? [p] : [];
  });
}

const rel = (p: string): string => relative(FRONTEND, p).split('\\').join('/');

function measure(): { ts: Record<string, number>; html: Record<string, number> } {
  const ts: Record<string, number> = {};
  for (const file of walk(SRC)) {
    const name = rel(file);
    if (SKIP_FILES.has(name)) continue;
    ts[name] = countTsLiterals(readFileSync(file, 'utf8'), file);
  }
  const html: Record<string, number> = {};
  for (const name of readdirSync(FRONTEND).filter((n) => n.endsWith('.html'))) {
    html[name] = countHtmlText(readFileSync(join(FRONTEND, name), 'utf8'));
  }
  return { ts, html };
}

const nonZero = (counts: Record<string, number>): Record<string, number> =>
  Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)));

const measured = measure();

if (process.env['UPDATE_I18N_RATCHET'] === '1') {
  const previous = JSON.parse(readFileSync(ALLOWANCE_FILE, 'utf8')) as Allowance;
  const next: Allowance = { migrated: previous.migrated, ts: nonZero(measured.ts), html: nonZero(measured.html) };
  writeFileSync(ALLOWANCE_FILE, `${JSON.stringify(next, null, 2)}\n`);
}

const allowance = JSON.parse(readFileSync(ALLOWANCE_FILE, 'utf8')) as Allowance;

/** The literals behind a count, for the failure message (so nobody has to guess which ones). */
function listFound(kind: 'ts' | 'html', name: string): string {
  const text = readFileSync(join(FRONTEND, name), 'utf8');
  const lines = kind === 'ts'
    ? findTsLiterals(text, name).map((f) => `  line ${f.line}: ${f.text}`)
    : findHtmlText(text).map((f) => `  ${f}`);
  return lines.slice(0, 40).join('\n');
}

function check(kind: 'ts' | 'html'): void {
  const counts = measured[kind];
  const allowed = allowance[kind];
  for (const name of Object.keys(allowed)) {
    it(`${name} is still a known file`, () => {
      expect(Object.keys(counts), `${name} is in the ${kind} allowance but no longer exists: remove it`).toContain(name);
    });
  }
  for (const [name, count] of Object.entries(counts)) {
    const limit = allowed[name] ?? 0;
    if (count === 0 && limit === 0) continue;
    it(`${name}: ${count} hard-coded (allowance ${limit})`, () => {
      expect(
        count,
        `${name} has ${count} hard-coded user-visible text(s), more than the ${limit} allowed. Put the text in the catalog (src/i18n/catalog) and use t()/plural() (data-i18n in HTML). Found:\n${listFound(kind, name)}`,
      ).toBeLessThanOrEqual(limit);
      expect(
        count,
        `${name} dropped to ${count} (allowance ${limit}). Lower it to ${count} in tests/i18n-ratchet.json (UPDATE_I18N_RATCHET=1) so it cannot grow back.`,
      ).toBeGreaterThanOrEqual(limit);
    });
  }
}

describe('i18n ratchet: TypeScript', () => check('ts'));
describe('i18n ratchet: HTML pages', () => check('html'));

describe('i18n ratchet: migrated files stay migrated', () => {
  it.each(allowance.migrated)('%s has no hard-coded text', (file) => {
    expect(existsSync(join(FRONTEND, file)), `${file} is listed as migrated but does not exist`).toBe(true);
    const counts = file.endsWith('.html') ? measured.html : measured.ts;
    expect(counts[file], `${file} was not scanned (wrong path?)`).toBeDefined();
    expect(counts[file]).toBe(0);
    expect(allowance.ts[file] ?? allowance.html[file] ?? 0).toBe(0);
  });
});

describe('i18n scanner', () => {
  it('counts prose in text positions only', () => {
    const source = `
      el.textContent = 'Plan your first trip';
      el.textContent = flag ? 'Public' : name;
      el.setAttribute('aria-label', 'Trip at a glance');
      el.setAttribute('aria-hidden', 'true');
      el.className = 'trip-card trip-card--skeleton';
      showToast('Something went wrong. Please try again.', 'error');
      const x = { label: 'Dates not set yet', id: 'trips-grid' };
      link.href = 'trip.html?tripId=1';
      console.log('Not user visible at all');
      el.textContent = t('dashboard.title');
    `;
    expect(countTsLiterals(source)).toBe(5);
  });

  it('counts the text and attributes inside markup literals once', () => {
    const source = 'el.innerHTML = `<p class="x">Hello there</p><button aria-label="Close dialog">${icon}</button>`;';
    expect(countTsLiterals(source)).toBe(2);
    expect(countTsLiterals('const html = `<a href="x">Open itinerary</a>`;')).toBe(1);
  });

  it('ignores catalog-driven text', () => {
    expect(countTsLiterals("el.textContent = t('a.b'); showToast(t('c.d'), 'info');")).toBe(0);
  });

  it('counts HTML text not covered by data-i18n', () => {
    const page = `<html><head><title data-i18n="a">T</title><meta name="description" content="Some words here"></head>
      <body><h1>Heading</h1><button data-i18n="b"><span>Inner words</span></button>
      <input placeholder="Type here" data-i18n-attr="placeholder:c"><img alt="A picture">
      <script>var s = "Not counted at all";</script><!-- Not counted either --></body></html>`;
    // meta description, h1, img alt
    expect(countHtmlText(page)).toBe(3);
  });
});
