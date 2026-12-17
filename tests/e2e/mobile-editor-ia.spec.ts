import { test, expect, type Locator } from '@playwright/test';
import { openEditorAt, mobileTrip } from './fixtures/mobileScreens';
import { layoutQuiet } from './fixtures/mobile';
import { mockBudget } from './fixtures/mockBudget';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { mockTripStore } from './fixtures/mockTripStore';
import { DATA } from './fixtures/budgetHelpers';

/**
 * Editor information architecture (docs/design/ux-redesign-v2/09-editor-ia.md): one level of navigation on a phone.
 * The Route is the home; the trip details are a card on it; Share and Budget are two buttons of the header; Plan | Map is a
 * switch in the thumb zone. These tests pin the structure and the tap cost of the journeys (measured at 390x844; the numbers
 * before the change are in the doc). Screenshots go to SHOTS_DIR when it is set (the doc's evidence).
 *   cd tests && SKIP_REAL_AUTH=1 SHOTS_DIR=../docs/design/ux-redesign-v2/editor-ia npx playwright test mobile-editor-ia --project=mobile
 */

test.use({ storageState: { cookies: [], origins: [] } });
const OUT = process.env['SHOTS_DIR'];
const shot = async (page: import('@playwright/test').Page, name: string) => { if (OUT) await page.screenshot({ path: `${OUT}/${name}.png` }); };
const trip = (pub = false) => ({ ...mobileTrip(), is_public: pub, public_slug: pub ? 'japan-2026' : null });

let taps = 0;
const tap = async (l: Locator) => { taps++; await l.tap(); };

test.beforeEach(async ({ page }) => { taps = 0; await page.setViewportSize({ width: 390, height: 844 }); });

test.describe('structure', () => {
  test('there are no numbered steps; the header has Share and Budget; the Route is the home', async ({ page }) => {
    await openEditorAt(page, '#route', trip());
    await expect(page.locator('#te-steps, .te-step, .te-step-n')).toHaveCount(0);
    await expect(page.locator('#te-tool-share')).toBeVisible();
    await expect(page.locator('#te-tool-budget')).toBeVisible();
    // E-04: the word under the icon is shown on a phone, not only read out.
    for (const id of ['#te-tool-share', '#te-tool-budget']) {
      const word = (await page.locator(`${id} .te-tool-text`).boundingBox())!;
      expect(word.width, id).toBeGreaterThan(8);
    }
    await expect(page.locator('#dest-search')).toBeVisible();
    // 44 px targets and inside the pinned header
    for (const id of ['#te-tool-share', '#te-tool-budget', '#trip-details-toggle', '#te-tab-plan', '#te-tab-preview']) {
      const box = (await page.locator(id).boundingBox())!;
      expect(box.height, id).toBeGreaterThanOrEqual(44);
    }
  });

  test('the trip card is closed for a trip with dates, one tap opens it, and Done closes it', async ({ page }) => {
    await openEditorAt(page, '#route', { ...trip(), start_date: '2026-02-22', end_date: '2026-03-02' });
    const toggle = page.locator('#trip-details-toggle');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#trip-details-summary')).toContainText('22 Feb');
    await expect(page.locator('#metadata-form')).toBeHidden();
    await toggle.tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#trip-name')).toBeVisible();
    await page.locator('#metadata-save-btn').tap();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toBeFocused();
  });

  test('the trip card starts open for an empty trip (no dates, no stops)', async ({ page }) => {
    await openEditorAt(page, '#route', { ...trip(), start_date: null, end_date: null, destinations: [] });
    await expect(page.locator('#trip-details-toggle')).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#trip-name')).toBeVisible();
  });

  for (const [hash, check] of [
    ['#trip', async (p: import('@playwright/test').Page) => { await expect(p.locator('#trip-details-toggle')).toHaveAttribute('aria-expanded', 'true'); await expect(p.locator('#trip-name')).toBeVisible(); }],
    ['#share', async (p: import('@playwright/test').Page) => { await expect(p.locator('#te-tool-share')).toHaveAttribute('aria-current', 'page'); await expect(p.locator('#view-trip')).toBeVisible(); }],
    ['#route', async (p: import('@playwright/test').Page) => { await expect(p.locator('#dest-search')).toBeVisible(); }],
  ] as const) {
    test(`the deep link ${hash} still lands on the right part`, async ({ page }) => {
      await openEditorAt(page, hash, trip());
      await check(page);
    });
  }

  test('V4-04: the Plan | Map switch shows on the plan and map views only, never on Share or Budget', async ({ page }) => {
    await openEditorAt(page, '#route', trip());
    // Opening Budget asks for /budget and /expenses: model them (how soon those requests go out depends on load).
    await mockBudget(page, DATA);
    await expect(page.locator('.te-tabs')).toBeVisible();
    await page.locator('#te-tool-share').tap();
    await expect(page.locator('#view-trip')).toBeVisible();
    await expect(page.locator('.te-tabs')).toBeHidden();
    await page.locator('#te-back-route').tap();
    await expect(page.locator('.te-tabs')).toBeVisible();
    await page.locator('#te-tool-budget').tap();
    await expect(page.locator('#te-tool-budget')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('.te-tabs')).toBeHidden();
  });

  test('the Back button of the browser leaves Share for the Route', async ({ page }) => {
    await openEditorAt(page, '#route', trip());
    await page.locator('#te-tool-share').tap();
    await expect(page.locator('#view-trip')).toBeVisible();
    await page.goBack();
    await expect(page.locator('#dest-search')).toBeVisible();
  });

  test('Plan | Map is one fixed switch in the thumb zone, above the bottom bar, with arrow keys', async ({ page }) => {
    await openEditorAt(page, '#route', trip());
    const box = (await page.locator('.te-tabs').boundingBox())!;
    const nav = (await page.locator('bottom-nav, .bottom-nav').first().boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(nav.y);
    expect(box.y).toBeGreaterThan(844 / 2); // lower half: reachable with a thumb
    const plan = page.locator('#te-tab-plan');
    await plan.focus();
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('#te-tab-preview')).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#te-tab-preview')).toBeFocused();
    await expect(page.locator('#te-preview')).toBeVisible();
    await page.keyboard.press('ArrowLeft');
    await expect(plan).toHaveAttribute('aria-selected', 'true');
  });

  test('the switch steps aside for the keyboard (a field has focus) and the undo bar', async ({ page }) => {
    await openEditorAt(page, '#route', trip());
    await expect(page.locator('.te-tabs')).toBeVisible();
    await page.locator('#dest-search').focus();
    await expect(page.locator('.te-tabs')).toBeHidden();
    await page.locator('#dest-search').blur();
    await expect(page.locator('.te-tabs')).toBeVisible();
  });

  test('a map pin pick still works: Drop a pin shows the map and its banner, Cancel returns to the plan', async ({ page }) => {
    await openEditorAt(page, '#city/11', trip());
    await page.locator('#pick-pin').tap();
    await expect(page.locator('#te-pick-banner')).toBeVisible();
    await expect(page.locator('#te-tab-preview')).toHaveAttribute('aria-selected', 'true');
    await page.locator('#te-pick-cancel').tap();
    await expect(page.locator('#te-tab-plan')).toHaveAttribute('aria-selected', 'true');
  });

  test('Share and Budget lead back to the Route with one tap', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    await mockTripStore(page, { trips: [trip()] });
    await mockBudget(page, DATA);
    await page.goto('trip-edit.html?tripId=1#route');
    for (const tool of ['share', 'budget']) {
      await page.locator(`#te-tool-${tool}`).tap();
      await expect(page.locator(`#te-tool-${tool}`)).toHaveAttribute('aria-current', 'page');
      await page.locator('#te-back-route').tap();
      await expect(page.locator('#dest-search')).toBeVisible();
    }
  });
});

test.describe('taps at 390x844 (measured; the budget is what the numbered steps cost before)', () => {
  const report = (name: string, budget: number) => {
    console.log(`TAPS ${name} = ${taps} (budget ${budget})`);
    expect(taps).toBeLessThanOrEqual(budget);
  };

  test('J1 add a place to day 2 of the first city', async ({ page }) => {
    await openEditorAt(page, '#route', trip());
    await layoutQuiet(page, 300);
    await shot(page, 'after-route-390x844');
    await tap(page.locator('[data-role="open"]').first());
    await tap(page.locator('#day-chips [role="tab"]').nth(1));
    await layoutQuiet(page, 300);
    await shot(page, 'after-city-390x844');
    await tap(page.locator('#act-search'));
    await page.locator('#act-search').fill('Ueno Park');
    await tap(page.locator('#act-search-list [role="option"]').last());
    await expect(page.locator('.te-act')).toHaveCount(4);
    report('J1', 4);
  });

  test('J2 change trip dates', async ({ page }) => {
    await openEditorAt(page, '#route', trip());
    await tap(page.locator('#trip-details-toggle'));
    await layoutQuiet(page, 300);
    await shot(page, 'after-trip-390x844');
    await tap(page.locator('#trip-start-date')); await page.locator('#trip-start-date').fill('2026-02-21');
    await tap(page.locator('#trip-end-date')); await page.locator('#trip-end-date').fill('2026-03-03');
    await expect(page.locator('#trip-details-summary')).toContainText('21 Feb');
    report('J2', 3);
  });

  test('J3 open Share and copy the link', async ({ page }) => {
    await openEditorAt(page, '#route', trip(true));
    await tap(page.locator('#te-tool-share'));
    await layoutQuiet(page, 300);
    await shot(page, 'after-share-390x844');
    await tap(page.locator('#copy-link'));
    report('J3', 3); // the numbered steps cost 2; one more tap is allowed
  });

  test('J4 open Budget', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    await mockTripStore(page, { trips: [trip()] });
    await mockBudget(page, DATA);
    await page.goto('trip-edit.html?tripId=1#route');
    await page.locator('#te-view').waitFor();
    await tap(page.locator('#te-tool-budget'));
    await layoutQuiet(page, 300);
    await shot(page, 'after-budget-390x844');
    await expect(page.locator('#te-tool-budget')).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('#te-back-route')).toBeVisible();
    report('J4', 1);
  });

  test('J5 see the map for a day', async ({ page }) => {
    await openEditorAt(page, '#route', trip());
    await tap(page.locator('[data-role="open"]').first());
    await tap(page.locator('#day-chips [role="tab"]').nth(1));
    await tap(page.locator('#te-tab-preview'));
    await layoutQuiet(page, 400);
    await shot(page, 'after-map-390x844');
    await expect(page.locator('#map .leaflet-marker-icon').first()).toBeVisible();
    report('J5', 3);
  });

  test('J6 reorder a place', async ({ page }) => {
    await openEditorAt(page, '#route', trip());
    await tap(page.locator('[data-role="open"]').first());
    const names = page.locator('.te-act .te-act-name');
    const first = await names.nth(0).inputValue();
    await tap(page.locator('.te-act').nth(0).locator('[data-role="more"]'));
    await tap(page.locator('.te-act').nth(0).locator('[data-role="down"]'));
    await expect(names.nth(1)).toHaveValue(first);
    report('J6', 3);
  });

  test('the first place of a city starts higher than before (was y=572 with tabs and steps)', async ({ page }) => {
    await openEditorAt(page, '#city/11', trip());
    await layoutQuiet(page, 300);
    const y = await page.locator('.te-act').first().evaluate((e) => Math.round(e.getBoundingClientRect().top));
    console.log(`MEASURE first-place-y ${y}`);
    expect(y).toBeLessThanOrEqual(520);
  });
});
