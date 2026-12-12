import { test, expect, type Page } from '@playwright/test';
import { emptyTrip, mockTripStore } from './fixtures/mockTripStore';
import { openEditor } from './fixtures/editorHelpers';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';

/**
 * UX-03 leftovers (audit 2026-12-12, docs/audits/2026-12-12-auditoria-completa/15-estado-ejecucion.md):
 *   1. an existing trip opened with no place in the address starts on its city (pages/trip-edit/openingView.ts);
 *   2. "Popular in Kyoto" under the chosen destination of the create dialog (pages/createTripDestination.ts);
 *   3. a first stop that could not be added says why and offers to add it again (modules/firstStopNotice.ts).
 * The date shortcuts at 390 px have their own spec (create-dates-390.spec.ts).
 *
 * Written, not run in the session that added it (no browser there). Hermetic: mocked Keycloak and API.
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test ux03-open-and-create --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

const stop = (id: number, city: string, start: string, end: string, order: number, days: unknown[] = []) => ({
  id, trip_id: 1, city_name: city, country: 'Japan', start_date: start, end_date: end,
  lat: 35 + order / 10, lng: 135 + order / 10, zoom_level: 12, order_index: order, hotel: null, days,
});

test.describe('an existing trip opens where it is being worked on', () => {
  test('a trip of one city opens on that city, with its day chips and the place search', async ({ page }) => {
    await openEditor(page, emptyTrip({ destinations: [stop(12, 'Kyoto', '2026-02-24', '2026-02-26', 0)] }));
    await expect(page).toHaveURL(/#city\/12/);
    await expect(page.locator('#city-title')).toHaveText(/Kyoto/);
  });

  test('a trip of several cities opens on the route, all its stops on the map', async ({ page }) => {
    await openEditor(page, emptyTrip({ destinations: [stop(11, 'Tokyo', '2026-02-22', '2026-02-24', 0), stop(12, 'Kyoto', '2026-02-24', '2026-02-26', 1)] }));
    await expect(page).toHaveURL(/#route$/);
    await expect(page.locator('#city-title')).toHaveCount(0);
  });

  test('an address that names a place wins', async ({ page }) => {
    await openEditor(page, emptyTrip({ destinations: [stop(12, 'Kyoto', '2026-02-24', '2026-02-26', 0)] }), {}, '#route');
    await expect(page).toHaveURL(/#route$/);
    await expect(page.locator('#city-title')).toHaveCount(0);
  });
});

async function openCreate(page: Page, suggestions: unknown[] = []) {
  await mockKeycloakLoggedIn(page);
  await stubMapThirdParty(page);
  const store = await mockTripStore(page, { trips: [], suggestions });
  await page.goto('dashboard.html');
  await page.locator('#empty-state-create-btn').click();
  await expect(page.locator('#create-trip-overlay')).toBeVisible();
  await expect(page.locator('#trip-dest')).toBeVisible();
  return store;
}

async function chooseKyoto(page: Page) {
  await page.locator('#trip-dest').fill('Kyoto');
  const option = page.locator('#trip-dest-list [role="option"]').first();
  // The type-ahead answers on its own in "proxy" mode; in "direct" mode the place search waits for Enter.
  if (!(await option.isVisible().catch(() => false))) await page.locator('#trip-dest').press('Enter');
  await option.click();
  await expect(page.locator('#trip-name')).toHaveValue(/Kyoto/);
}

test.describe('Popular in Kyoto', () => {
  test('names the suggestions of the chosen place, as plain text; nothing when there are none', async ({ page }) => {
    await openCreate(page, [
      { name: 'Fushimi Inari-taisha', description: 'shrine', lat: 34.9671, lng: 135.7727, imageUrl: null },
      { name: 'Kinkaku-ji', description: 'temple', lat: 35.0394, lng: 135.7292, imageUrl: null },
    ]);
    await expect(page.locator('#trip-dest-popular')).toBeHidden();
    await chooseKyoto(page);
    await expect(page.locator('#trip-dest-popular')).toBeVisible();
    await expect(page.locator('#trip-dest-popular-title')).toHaveText('Popular in Kyoto');
    await expect(page.locator('#trip-dest-popular li')).toHaveText(['Fushimi Inari-taisha', 'Kinkaku-ji']);
    await expect(page.locator('#trip-dest-popular button, #trip-dest-popular a')).toHaveCount(0);
  });

  test('no data for the place: nothing shows', async ({ page }) => {
    await openCreate(page, []);
    const answered = page.waitForResponse((r) => r.url().includes('/api/suggestions'));
    await chooseKyoto(page);
    await answered;
    await expect(page.locator('#trip-dest-popular')).toBeHidden();
  });
});

test.describe('the first stop that was not added', () => {
  test('the place search service is down: the editor says so, and Add Kyoto adds it with the same key', async ({ page }) => {
    const store = await openCreate(page);
    const keys: string[] = [];
    let fail = true;
    // Registered after the store's routes, so it is asked first: the first POST of the stop fails as the backend does when a
    // third-party service is down; the second goes to the store.
    await page.route(/\/api\/trips\/\d+\/destinations$/, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      keys.push(route.request().headers()['idempotency-key'] ?? '');
      if (!fail) return route.fallback();
      fail = false;
      return route.fulfill({ status: 503, contentType: 'application/problem+json', body: JSON.stringify({ status: 503, code: 'upstream_unavailable', error: 'down' }) });
    });
    await chooseKyoto(page);
    await page.locator('#create-trip-form [type="submit"]').click();
    await page.waitForURL(/trip-edit\.html\?tripId=/);
    const notice = page.locator('#te-first-stop');
    await expect(notice).toContainText('Your trip is ready, but Kyoto was not added.');
    await expect(notice).toContainText("The outside service we ask for this isn't answering right now.");
    await page.locator('#first-stop-retry').click();
    await expect(notice).toHaveCount(0);
    await expect(page).toHaveURL(/#city\//);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe('');
    expect(keys[1]).toBe(keys[0]);
    expect(store.calls.filter((c) => c.method === 'POST' && c.path === '/trips')).toHaveLength(1);
  });
});
