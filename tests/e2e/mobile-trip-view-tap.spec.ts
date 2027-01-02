import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';
import { isoFromToday, japanTrip, routeOwnerTrip, trip } from './fixtures/mockTripView';
import { CLS_INIT, CLS_BUDGET, MIN_TARGET, readCls, layoutQuiet, frames } from './fixtures/mobile';

/**
 * WP-08 / P5 on a phone: the dashboard card's Edit row is reachable with the thumb without scrolling,
 * the trip page works by touch while its map code is still loading (the day filter and the city cards), and
 * the page does not jump while the trip arrives.
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test mobile-trip-view-tap --project=mobile --project=mobile-android
 */

test.use({ storageState: { cookies: [], origins: [] } });

async function openTrip(page: Page, url: string): Promise<void> {
  await mockKeycloakLoggedIn(page);
  await mockApi(page);
  await stubMapThirdParty(page);
  await stubWidgetApis(page);
  await routeOwnerTrip(page, japanTrip(), {});
  await page.goto(url);
}

test.describe('dashboard trip card', () => {
  test('at 360x640 the first card and its More button are on screen without scrolling, and tapping the card opens the trip', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await mockKeycloakLoggedIn(page);
    // The soonest upcoming trip is the banner's (its card is left out), so an earlier one takes the banner and Japan 2027 is the card.
    // Dates from today (ui-layout-review rule 12): with fixed 2026-12-20 to 22 the trip ended on Dec 22, stopped being
    // upcoming, lost the banner to Japan 2027 and became the first card itself, so the tap opened tripId=40.
    const earlier = trip({ id: 40, name: 'Earlier trip', description: null, start_date: isoFromToday(10), end_date: isoFromToday(12), is_public: false, public_slug: null }, []);
    await mockApi(page, { trips: [earlier, japanTrip()] });
    await page.goto('dashboard.html');

    const card = page.locator('#trips-grid .trip-card:not(.trip-card--skeleton)').first();
    await expect(card).toBeVisible();
    // V4-02: the card's one overflow button (Edit moved into its sheet), a 44 px square on the body.
    const edit = card.locator('.trip-card-more');
    await expect(edit).toHaveAttribute('aria-label', /^More actions for /);
    await frames(page);
    for (const button of [edit]) {
      const box = (await button.boundingBox())!;
      expect(box.height, 'target height').toBeGreaterThanOrEqual(MIN_TARGET);
      expect(box.width, 'target width').toBeGreaterThanOrEqual(MIN_TARGET);
      expect(box.y + box.height, 'bottom edge inside the first screen').toBeLessThanOrEqual(640);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // The whole card is one stretched link: the link sits over the cover, so a tap on the card lands on it.
    await card.locator('.trip-card-link').tap();
    await page.waitForURL(/trip\.html\?tripId=11$/);
  });
});

test.describe('trip page by touch', () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
  });

  test('tapping a city card opens that city, and its day filter works as soon as it is tapped (map code may still be loading)', async ({ page }) => {
    await openTrip(page, 'trip.html?tripId=11');
    const cards = page.locator('#overview-cities .city-card');
    await expect(cards).toHaveCount(5);
    await cards.nth(1).scrollIntoViewIfNeeded();
    await cards.nth(1).tap();
    await page.waitForURL(/destIndex=1/);
    await expect(page.locator('#trip-title')).toHaveText('Kyoto');

    const days = page.locator('#day-selector .day-btn');
    await expect(days).toHaveCount(2);
    // No waiting for the map: the tap itself brings it in and then applies the filter.
    await days.nth(0).tap();
    await expect(days.nth(0)).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('#map.leaflet-container')).toBeVisible();
    await expect(page.locator('#map .leaflet-marker-icon.custom-marker')).not.toHaveCount(0);
    await expect(page.locator('#legend-grid .day-group:not([hidden])')).toHaveCount(1);

    // Tapping the same day again clears the filter.
    await days.nth(0).tap();
    await expect(days.nth(0)).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#legend-grid .day-group:not([hidden])')).toHaveCount(2);
  });

  test('the hotel button works by touch even before the map was on screen', async ({ page }) => {
    await openTrip(page, 'trip.html?tripId=11&destIndex=1');
    const hotel = page.locator('#hotel-btn');
    await expect(hotel).toBeVisible();
    await hotel.tap();
    await expect(page.locator('#map.leaflet-container')).toBeVisible();
    await expect.poll(() => page.evaluate(() => (window as unknown as { currentMap?: { getZoom(): number } }).currentMap?.getZoom())).toBe(15);
  });

  test('the overview map is a placeholder first and becomes the real map with every city marked', async ({ page }) => {
    await openTrip(page, 'trip.html?tripId=11');
    await expect(page.locator('#overview-cities .city-card')).toHaveCount(5);
    await page.locator('#overview-map-slot').scrollIntoViewIfNeeded();
    await expect(page.locator('#map .leaflet-marker-icon.custom-marker')).toHaveCount(5);
    await expect(page.locator('#map .leaflet-control-attribution')).toContainText('OpenStreetMap contributors');
  });

  test('does not jump while the trip arrives (CLS at or under the plan target on a slow phone)', async ({ page, browserName }, testInfo) => {
    test.fixme(browserName !== 'chromium', 'CDP throttling is Chromium-only');
    test.setTimeout(90_000);
    await page.addInitScript(CLS_INIT);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 150, downloadThroughput: (1.6 * 1024 * 1024) / 8, uploadThroughput: (750 * 1024) / 8,
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    await openTrip(page, 'trip.html?tripId=11');
    await expect(page.locator('#trip-title')).toHaveText('Japan 2027', { timeout: 30_000 });
    await layoutQuiet(page, 3000, 20_000);
    const { cls, shifts, supported } = await readCls(page);
    test.fixme(!supported, 'layout-shift entries unavailable');
    testInfo.annotations.push({ type: 'cls', description: `${cls}: ${shifts.map((s) => `${s.v.toFixed(3)} ${s.n.join(',')}`).join(' | ')}` });
    expect(cls, `CLS ${cls}`).toBeLessThanOrEqual(CLS_BUDGET);
  });
});
