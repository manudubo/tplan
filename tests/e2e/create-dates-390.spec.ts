import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';

/**
 * UX-03 (audit 2026-12-12): the length shortcuts of the create dialog wrapped into a ragged second line at 390 px (five
 * buttons of different widths in a wrapping row). Now: the four lengths on one row, equal widths, one height, inside the
 * dialog; "Pick dates" on its own row, at the start edge; nothing scrolls sideways. English and Spanish ("2 semanas" is the
 * longest label), 390, 360 and 320 px, light and dark.
 *
 * Written, not run in the session that added it (no browser there).
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test create-dates-390 --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

async function openDialog(page: Page, width: number, scheme: 'light' | 'dark'): Promise<void> {
  await page.setViewportSize({ width, height: 844 });
  await page.emulateMedia({ colorScheme: scheme });
  await mockKeycloakLoggedIn(page);
  await mockApi(page, { trips: [] });
  await stubMapThirdParty(page);
  await page.goto('dashboard.html');
  await page.locator('#empty-state-create-btn').click();
  await expect(page.locator('#create-trip-overlay')).toBeVisible();
  await expect(page.locator('#create-trip-overlay .qd-lengths .qd-chip').first()).toBeVisible();
}

async function geometry(page: Page) {
  return page.evaluate(() => {
    const row = document.querySelector<HTMLElement>('#create-trip-overlay .qd-lengths')!;
    const chips = [...row.querySelectorAll<HTMLElement>('.qd-chip:not(.qd-pick)')].map((el) => el.getBoundingClientRect());
    const pick = row.querySelector<HTMLElement>('.qd-pick')!.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    const dlg = document.querySelector<HTMLElement>('#create-trip-overlay')!;
    return {
      tops: chips.map((r) => Math.round(r.top)),
      widths: chips.map((r) => r.width),
      heights: chips.map((r) => r.height),
      lefts: chips.map((r) => r.left),
      rowLeft: box.left,
      rowRight: box.right,
      pickTop: pick.top,
      pickLeft: pick.left,
      chipsBottom: Math.max(...chips.map((r) => r.bottom)),
      over: dlg.scrollWidth - dlg.clientWidth,
      page: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

for (const locale of ['en-US', 'es-AR'] as const) {
  test.describe(`date shortcuts in the create dialog (${locale})`, () => {
    test.use({ locale });
    for (const width of [390, 360, 320]) {
      for (const scheme of ['light', 'dark'] as const) {
        test(`${width} px ${scheme}: four equal lengths on one row, Pick dates below at the start, no sideways scroll`, async ({ page }) => {
          await openDialog(page, width, scheme);
          const g = await geometry(page);
          expect(g.tops.length).toBe(4);
          expect(new Set(g.tops).size, 'the four lengths share one row').toBe(1);
          expect(Math.max(...g.widths) - Math.min(...g.widths), 'equal columns').toBeLessThanOrEqual(1);
          expect(Math.max(...g.heights) - Math.min(...g.heights), 'one height').toBeLessThanOrEqual(1);
          expect(Math.min(...g.heights)).toBeGreaterThanOrEqual(43.5);
          expect(g.lefts[0]! - g.rowLeft).toBeLessThanOrEqual(1);
          expect(g.pickTop).toBeGreaterThanOrEqual(g.chipsBottom);
          expect(Math.abs(g.pickLeft - g.rowLeft), 'Pick dates starts on the row edge').toBeLessThanOrEqual(1);
          expect(g.over).toBeLessThanOrEqual(0);
          expect(g.page).toBeLessThanOrEqual(0);
        });
      }
    }
  });
}
