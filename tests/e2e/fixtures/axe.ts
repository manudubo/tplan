import { readFileSync } from 'node:fs';
import type { Page, TestInfo } from '@playwright/test';

/**
 * One loader for axe-core in the specs (audit 2026-12-12, QA-03). axe-core is not a dependency of tests/: CI installs the pinned
 * version with `npm i --no-save --ignore-scripts axe-core@4.12.1` and points AXE_CORE_PATH at its axe.min.js. Locally, set
 * AXE_CORE_PATH or install it the same way.
 *
 * Without axe a spec's axe tests are `fixme` (a precondition said out loud, e2e-hygiene.test.ts). That is right on a laptop and
 * wrong in CI, where it turned seven specs' axe tests into a green skip that nobody noticed: with CI_AXE=1 (set by the
 * workflow steps that run them, guarded by frontend/tests/axe-in-ci.test.ts) a missing axe-core is an error when the spec loads,
 * so the job fails instead of skipping.
 */

export const AXE_VERSION = '4.12.1';
export const REQUIRE_AXE = process.env['CI_AXE'] === '1';
export const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'];

function loadAxe(): string | null {
  const candidates: string[] = [];
  if (process.env['AXE_CORE_PATH']) candidates.push(process.env['AXE_CORE_PATH']);
  try {
    candidates.push(require.resolve('axe-core/axe.min.js'));
  } catch {
    // not installed
  }
  for (const file of candidates) {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      // try the next
    }
  }
  if (REQUIRE_AXE) {
    throw new Error(`CI_AXE=1 but axe-core is not readable (AXE_CORE_PATH=${process.env['AXE_CORE_PATH'] ?? '(unset)'}): install axe-core@${AXE_VERSION} and set AXE_CORE_PATH`);
  }
  return null;
}

/** The axe-core source to evaluate in a page, or null when it is not installed (the axe tests are then fixme). */
export const AXE: string | null = loadAxe();

export const AXE_MISSING = 'axe-core is not installed: `npm i --no-save --ignore-scripts axe-core@4.12.1` in tests/, or set AXE_CORE_PATH';

export interface AxeViolation { id: string; impact: string | null; help: string; nodes: string[] }

/** The impacts that fail a test. A minor or moderate finding is recorded on the test (annotation) and does not fail it. */
export const BLOCKING_IMPACTS = ['serious', 'critical'];

/**
 * Run axe in the page. `context` is what axe.run takes (a selector, or `{ include, exclude }`); `runOnly` defaults to the WCAG
 * 2.2 AA tags. Returns every violation, with its impact.
 */
export async function runAxe(page: Page, opts: { context?: unknown; runOnly?: unknown } = {}): Promise<AxeViolation[]> {
  if (!AXE) throw new Error(AXE_MISSING);
  // Injected once per document (a navigation drops it).
  if (!(await page.evaluate(() => 'axe' in window))) await page.evaluate(AXE);
  return page.evaluate(async ({ context, runOnly }: { context: unknown; runOnly: unknown }) => {
    type Raw = { id: string; impact: string | null; help: string; nodes: Array<{ target: string[]; any: Array<{ message: string }> }> };
    const axe = (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Raw[] }> } }).axe;
    const target = typeof context === 'string' ? document.querySelector(context) : context ?? document;
    const res = await axe.run(target, { runOnly });
    return res.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n) => `${n.target.join(' ')}: ${n.any[0]?.message ?? ''}`) }));
  }, { context: opts.context ?? null, runOnly: opts.runOnly ?? { type: 'tag', values: AXE_TAGS } });
}

/** The violations that fail a test (serious or critical); the others are written on the test as `axe-minor` annotations. */
export function blockingViolations(found: AxeViolation[], testInfo: TestInfo, known: string[] = []): AxeViolation[] {
  const open = found.filter((v) => !known.includes(v.id));
  for (const v of open.filter((x) => !BLOCKING_IMPACTS.includes(x.impact ?? ''))) {
    testInfo.annotations.push({ type: 'axe-minor', description: `${v.id} (${v.impact ?? 'no impact'}): ${v.help} at ${v.nodes.slice(0, 3).join(' | ')}` });
  }
  return open.filter((v) => BLOCKING_IMPACTS.includes(v.impact ?? ''));
}
