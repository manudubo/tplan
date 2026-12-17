import { test, expect, type Page } from '@playwright/test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PAGES, openThemed, type PageCase } from './fixtures/layoutPages';
import { LAYOUT_THEMES, LAYOUT_WIDTHS, type LayoutTheme } from './fixtures/layoutAssertions';
import { openStyleguide } from './fixtures/styleguidePage';
import { AXE, AXE_MISSING, runAxe } from './fixtures/axe';
import { pixelDiff } from './fixtures/pixelDiff';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { mockOpenMeteo } from './fixtures/mockOpenMeteo';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';
import { activeTrip, upcomingTrip, undatedTrip } from './fixtures/mockTripView';

/**
 * UX review of a pull request (docs/practices/ux-review-ci.md, workflow .github/workflows/ux-review.yml): for each view the pull
 * request touches, a screenshot at 390, 768, 1280 and 1920 px in light and dark, axe on the same page, and a comparison with the
 * committed visual baseline of tests/e2e/visual.spec.ts where one exists (today only 390 and 1280 px are baselined).
 *
 * It REPORTS, it never fails on what it finds: every axe violation and every picture difference is written to a record that
 * scripts/ux-review/build-summary.mjs turns into the summary the comment job reads. A test fails only when its page does not open
 * (a fixture that drifted), and that shot is then missing from the summary.
 *
 * Opt-in like ui-review-shots.spec.ts: without UX_REVIEW_DIR it defines no tests, so the per-PR `chromium` run reports nothing.
 *
 *   cd tests && UX_REVIEW_DIR=/tmp/ux UX_REVIEW_VIEWS=profile,landing SKIP_REAL_AUTH=1 AXE_CORE_PATH=... \
 *     npx playwright test --project=chromium e2e/ux-review.spec.ts
 *
 * Files: <dir>/shots/<view>-<width>-<theme>.png, <dir>/diffs/<same>.png (baseline | this run | diff) and <dir>/records/<same>.json.
 * Escrito, sin correr: no browser exists where it was written.
 */
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });

const DIR = process.env['UX_REVIEW_DIR'];
const MAP = JSON.parse(readFileSync(resolve(__dirname, '../../scripts/ux-review/view-map.json'), 'utf8')) as { views: string[] };
const SNAPSHOT_DIR = resolve(__dirname, 'visual.spec.ts-snapshots');
const VISUAL_CSS = readFileSync(resolve(__dirname, 'fixtures/visual.css'), 'utf8');
// The same tolerance as expect.toHaveScreenshot in playwright.config.ts (maxDiffPixelRatio): below it, a picture matches.
const MAX_DIFF_RATIO = 0.002;

interface View {
  open: (page: Page, width: number, theme: LayoutTheme) => Promise<void>;
  fullPage?: boolean;
}

const layoutPage = (i: number) => (p: Page, width: number, theme: LayoutTheme) => openThemed(p, PAGES[i]!, width, theme);

// One opener per view id of scripts/ux-review/view-map.json, with the fixtures of visual.spec.ts (same names, so the baselines of
// that spec are the ones compared here).
const VIEWS: Record<string, View> = {
  'landing': { open: layoutPage(0) },
  'dashboard': { open: layoutPage(1) },
  'dialog-create-trip': {
    // As in visual.spec.ts: the create-trip form over the dashboard, opened by a click.
    open: async (p, width, theme) => {
      const dashboard: PageCase = {
        name: 'dashboard for the dialog',
        signedIn: true,
        edges: () => [],
        open: async (q) => {
          await mockKeycloakLoggedIn(q);
          await stubMapThirdParty(q);
          await stubWidgetApis(q);
          await mockOpenMeteo(q);
          await mockApi(q, { trips: [activeTrip, upcomingTrip(5), undatedTrip] });
          await q.goto('dashboard.html');
          await expect(q.locator('#new-trip-btn')).toBeVisible();
        },
      };
      await openThemed(p, dashboard, width, theme);
      await p.locator('#new-trip-btn').click();
      await expect(p.locator('#create-trip-form')).toBeVisible();
      await p.evaluate(() => document.fonts.ready);
    },
  },
  'trip-city': { open: layoutPage(2) },
  'profile': { open: layoutPage(3) },
  'editor-route': { open: layoutPage(4) },
  'styleguide': { open: (p, width, theme) => openStyleguide(p, width, theme), fullPage: true },
};

function requestedViews(): string[] {
  const ids = (process.env['UX_REVIEW_VIEWS'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = ids.filter((v) => !MAP.views.includes(v) || !VIEWS[v]);
  if (ids.length === 0 || unknown.length) throw new Error(`UX_REVIEW_VIEWS must name views of scripts/ux-review/view-map.json; got ${JSON.stringify(ids)}`);
  const missingOpener = MAP.views.filter((v) => !VIEWS[v]);
  if (missingOpener.length) throw new Error(`views without an opener in ux-review.spec.ts: ${missingOpener.join(', ')}`);
  return ids;
}

/** Pictures shift under a still page only by what fixtures/visual.css hides; also stop motion and focus (as visual.spec.ts). */
async function still(p: Page): Promise<void> {
  await p.emulateMedia({ reducedMotion: 'reduce' });
  await p.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur?.(); window.scrollTo(0, 0); });
}

for (const view of DIR ? requestedViews() : []) {
  for (const width of LAYOUT_WIDTHS) {
    for (const theme of LAYOUT_THEMES) {
      const name = `${view}-${width}-${theme}`;
      test(`ux-review: ${view} at ${width}px, ${theme} (screenshot, axe, baseline)`, async ({ page: p, context }) => {
        test.fixme(!AXE, AXE_MISSING);
        const out = resolve(DIR as string);
        for (const sub of ['shots', 'diffs', 'records']) mkdirSync(resolve(out, sub), { recursive: true });
        const spec = VIEWS[view]!;
        await spec.open(p, width, theme);
        await still(p);
        const png = await p.screenshot({ fullPage: spec.fullPage ?? false, animations: 'disabled', caret: 'hide', scale: 'css', style: VISUAL_CSS });
        writeFileSync(resolve(out, 'shots', `${name}.png`), png);

        const found = await runAxe(p);

        // The baseline of visual.spec.ts for this picture, if one is committed; a missing one is reported, never a failure.
        const baseline = resolve(SNAPSHOT_DIR, `${name}-visual-${process.platform}.png`);
        let visual: { status: 'missing' } | { status: 'match' | 'diff'; ratio: number } = { status: 'missing' };
        if (existsSync(baseline)) {
          const scratch = await context.newPage();
          const d = await pixelDiff(scratch, readFileSync(baseline), png);
          await scratch.close();
          visual = { status: d.ratio > MAX_DIFF_RATIO ? 'diff' : 'match', ratio: d.ratio };
          if (visual.status === 'diff') writeFileSync(resolve(out, 'diffs', `${name}.png`), d.composite);
        }

        writeFileSync(resolve(out, 'records', `${name}.json`), JSON.stringify({
          view,
          width,
          theme,
          // help and the first targets are for the person reading the artifact; the summary keeps only id and impact.
          axe: found.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.slice(0, 5) })),
          visual,
        }));
      });
    }
  }
}
