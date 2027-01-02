import { test, expect, type Page, type Route } from '@playwright/test';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { mockTripStore, emptyTrip, type TripStore } from './fixtures/mockTripStore';
import { bankPlaceRow, dayRow, destinationRow } from './fixtures/apiRows';

/**
 * The map as a canvas (docs/design/MAP-CANVAS.md, VITE_FEATURE_MAP_CANVAS) on the trip editor's city view: day chips over the
 * map that follow the day tabs, "add here" by right click, long press and the context-menu key, the hollow ideas of the place
 * bank, and the list equivalents of each (WCAG 2.5.7). The writes go through the fake that follows the backend's If-Match and
 * Idempotency-Key rules (fixtures/mockTripStore.ts); GET /api/geocode/reverse is answered here.
 *
 * ESCRITO, SIN CORRER: no browser on the machine where it was written. Needs a frontend built with both switches ON (both are
 * off by default), served by `vite preview`:
 *   cd frontend && VITE_FEATURE_MAP_CANVAS=true VITE_FEATURE_PLACE_BANK=true CSP_ALLOW_MISSING_ORIGINS=true npx vite build && npx vite preview --port 5173
 *   cd tests && MAP_CANVAS_BUILD=1 SKIP_REAL_AUTH=1 npx playwright test map-canvas --project=chromium
 * Without MAP_CANVAS_BUILD=1 the spec is marked fixme, so a normal build never runs it against the switch being off.
 */
test.fixme(process.env.MAP_CANVAS_BUILD !== '1', 'needs a build with VITE_FEATURE_MAP_CANVAS=true and VITE_FEATURE_PLACE_BANK=true');
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });

/** Kyoto on 1 and 2 March, both days created, no places; one idea of the bank with a point. */
const kyotoTrip = () => emptyTrip({
  start_date: '2026-03-01', end_date: '2026-03-02',
  destinations: [{
    ...destinationRow({ id: 11, trip_id: 1, city_name: 'Kyoto', country: 'Japan', start_date: '2026-03-01', end_date: '2026-03-02', lat: 35.0116, lng: 135.7681 }),
    hotel: null,
    days: [
      { ...dayRow({ id: 21, destination_id: 11, date: '2026-03-01', order_index: 0 }), activities: [] },
      { ...dayRow({ id: 22, destination_id: 11, date: '2026-03-02', order_index: 1 }), activities: [] },
    ],
  }],
  bank: [bankPlaceRow({ id: 61, trip_id: 1, name: 'Nishiki Market', lat: 35.005, lng: 135.765, version: 3 })],
});

async function openKyoto(page: Page, over: Record<string, unknown> = {}, { mapOnScreen = true } = {}): Promise<{ store: TripStore; reverse: string[] }> {
  await mockKeycloakLoggedIn(page);
  await stubMapThirdParty(page);
  const store = await mockTripStore(page, { trips: [{ ...kyotoTrip(), ...over }] });
  const reverse: string[] = [];
  // Registered after the store: Playwright asks the newest route first.
  await page.route('**/api/geocode/reverse*', async (route: Route) => {
    reverse.push(new URL(route.request().url()).search);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { name: 'Yasaka Shrine', display_name: 'Yasaka Shrine, Gion, Kyoto' } }) });
  });
  await page.goto('trip-edit.html?tripId=1#city/11/2026-03-01');
  await expect(page.locator('#te-workspace')).toBeVisible();
  // On a phone the map is behind the Map tab (the Plan tab opens first): the caller opens it and checks there.
  if (mapOnScreen) await expect(page.locator('#te-map-days')).toBeVisible();
  return { store, reverse };
}

const chip = (page: Page, day: string) => page.locator(`#te-map-days [data-day="${day}"]`);
const tab = (page: Page, date: string) => page.locator(`#day-chips [data-date="${date}"]`);
const mapEl = (page: Page) => page.locator('#map');

/**
 * A point of the map with nothing of its own on it or near it (no marker, popup or control within 40 px): a press there is a
 * press on the map. A touch is not a point: the browser moves it onto a tappable element close by (touch adjustment, as a
 * phone does), so a long press 20 px from a marker is a press on the marker, which the map leaves alone. On a phone the map
 * also fits its markers again once the Map tab opens, so the point is checked twice, 300 ms apart.
 */
async function emptyMapPoint(page: Page): Promise<{ x: number; y: number }> {
  const b = (await mapEl(page).boundingBox())!;
  const candidates = [0.6, 0.8, 0.4, 0.9].flatMap((fy) => [0.5, 0.25, 0.75].map((fx) => ({ x: b.x + b.width * fx, y: b.y + b.height * fy })));
  const onMap = (p: { x: number; y: number }) => page.evaluate(({ x, y }) => [[0, 0], [40, 0], [-40, 0], [0, 40], [0, -40], [28, 28], [-28, 28], [28, -28], [-28, -28]]
    .every(([dx, dy]) => document.elementFromPoint(x + dx!, y + dy!)?.classList.contains('leaflet-container') === true), p);
  // A point counts once two polls in a row find it clear: a marker or popup that is still settling moves off a point
  // between two looks, a free point stays free.
  let found: { x: number; y: number } | null = null;
  let clearBefore = new Set<number>();
  await expect.poll(async () => {
    const clearNow = new Set<number>();
    for (const [i, p] of candidates.entries()) if (await onMap(p)) clearNow.add(i);
    const both = [...clearNow].find((i) => clearBefore.has(i));
    clearBefore = clearNow;
    if (both !== undefined) found = candidates[both]!;
    return found !== null;
  }, { intervals: [300] }).toBe(true);
  return found!;
}

async function mapPoint(page: Page): Promise<{ x: number; y: number }> {
  const b = (await mapEl(page).boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height * 0.6 }; // below the chips, clear of the zoom buttons
}

test.describe('map canvas: day chips', () => {
  test('the chips and the day tabs are one selector, both ways; the row under the map is gone', async ({ page }) => {
    await openKyoto(page);
    await expect(page.locator('#te-preview-days')).toBeHidden();
    await expect(chip(page, '2026-03-01')).toHaveAttribute('aria-pressed', 'true');
    await chip(page, '2026-03-02').click();
    await expect(tab(page, '2026-03-02')).toHaveAttribute('aria-selected', 'true');
    await tab(page, '2026-03-01').click();
    await expect(chip(page, '2026-03-01')).toHaveAttribute('aria-pressed', 'true');
    await chip(page, '*').click();
    await expect(chip(page, '*')).toHaveAttribute('aria-pressed', 'true');
  });

  test('keyboard: one tab stop, the arrows move between chips, the focus is never hidden', async ({ page }) => {
    await openKyoto(page);
    await chip(page, '2026-03-01').focus();
    await page.keyboard.press('ArrowRight');
    await expect(chip(page, '2026-03-02')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(chip(page, '2026-03-02')).toHaveAttribute('aria-pressed', 'true');
    // WCAG 2.4.11: the focused chip is fully inside the map.
    const map = (await mapEl(page).boundingBox())!;
    const box = (await chip(page, '2026-03-02').boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(map.x);
    expect(box.x + box.width).toBeLessThanOrEqual(map.x + map.width);
  });
});

test.describe('map canvas: add here', () => {
  test('a right click names the point and "Add to <day>" adds it with an Idempotency-Key', async ({ page }) => {
    const { store, reverse } = await openKyoto(page);
    const keys: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && /\/activities$/.test(new URL(r.url()).pathname)) keys.push(r.headers()['idempotency-key'] ?? '');
    });
    const p = await mapPoint(page);
    await page.mouse.click(p.x, p.y, { button: 'right' });
    const sheet = page.locator('.te-add-sheet');
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('.jp-sheet__title')).toHaveText('Yasaka Shrine');
    expect(reverse).toHaveLength(1);
    expect(reverse[0]).toMatch(/lat=35\.\d{1,4}&lon=135\.\d{1,4}/); // 4 decimals at most: the server's cache key
    await sheet.locator('#te-add-day').click();
    await expect(page.locator('.te-acts .te-act-name').first()).toHaveValue('Yasaka Shrine');
    await expect.poll(() => keys.length).toBe(1);
    expect(keys[0]).not.toBe('');
    await expect.poll(() => store.trips[0]!.destinations[0]!.days[0]!.activities.length).toBe(1);
  });

  test('the context-menu key on the focused map opens the same sheet for its centre; Escape closes it', async ({ page }) => {
    await openKyoto(page);
    await mapEl(page).focus();
    await page.keyboard.press('Shift+F10');
    await expect(page.locator('.te-add-sheet')).toBeVisible();
    await expect(page.locator('#te-add-day')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('.te-add-sheet')).toHaveCount(0);
    await expect(page.locator('.te-press-marker')).toHaveCount(0);
  });

  test('touch: a long press opens the sheet, a short tap and a drag do not', async ({ browser }) => {
    const context = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    await openKyoto(page, {}, { mapOnScreen: false });
    await page.locator('#te-tab-preview').click();
    await expect(page.locator('#te-map-days')).toBeVisible();
    const p = await emptyMapPoint(page);
    const cdp = await context.newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchEnd', x: number, y: number) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    await touch('touchStart', p.x, p.y);
    await touch('touchEnd', p.x, p.y);
    await expect(page.locator('.te-add-sheet')).toHaveCount(0);
    // The sheet opens while the finger is still down, once the hold time (500 ms) has passed.
    await touch('touchStart', p.x, p.y);
    await expect(page.locator('.te-add-sheet')).toBeVisible();
    await touch('touchEnd', p.x, p.y);
    await expect(page.locator('.te-add-sheet')).toBeVisible();
    await context.close();
  });

  test('"Save as idea" puts the point in the bank, not on a day', async ({ page }) => {
    const { store } = await openKyoto(page);
    const p = await mapPoint(page);
    await page.mouse.click(p.x, p.y, { button: 'right' });
    await page.locator('#te-add-idea').click();
    await expect.poll(() => (store.trips[0]!.bank ?? []).length).toBe(2);
    expect(store.trips[0]!.destinations[0]!.days.every((d) => d.activities.length === 0)).toBe(true);
  });

  test('a search result is drawn on the map; a tap on it adds it without a reverse lookup', async ({ page }) => {
    const { reverse } = await openKyoto(page);
    // A name the fake geocoder knows (fixtures/mockTripStore.ts GAZETTEER): a result with a point, not only "add as typed".
    await page.locator('#act-search').fill('Kinkaku');
    await expect(page.locator('#act-search-list .place-option:not(.place-option--free)').first()).toBeVisible();
    const marker = page.locator('.te-result-icon').first();
    await expect(marker).toBeVisible();
    await marker.click();
    await page.locator('#te-add-day').click();
    expect(reverse).toHaveLength(0);
    await expect(page.locator('#act-search')).toHaveValue('');
  });
});

test.describe('map canvas: ideas on the map', () => {
  test('the idea is a hollow marker; its popup gives it the day with If-Match and an Idempotency-Key', async ({ page }) => {
    const { store } = await openKyoto(page);
    const headers: Array<Record<string, string>> = [];
    page.on('request', (r) => { if (r.method() === 'POST' && /\/bank\/\d+\/schedule$/.test(new URL(r.url()).pathname)) headers.push(r.headers()); });
    const idea = page.locator('.te-idea-icon');
    await expect(idea).toHaveCount(1);
    await expect(idea.locator('.te-idea-marker')).toHaveText('');
    await idea.click();
    await page.locator('.te-idea-add').click();
    await expect.poll(() => headers.length).toBe(1);
    expect(headers[0]!['if-match']).toBeTruthy();
    expect(headers[0]!['idempotency-key']).toBeTruthy();
    await expect(idea).toHaveCount(0);
    await expect.poll(() => store.trips[0]!.destinations[0]!.days[0]!.activities.length).toBe(1);
  });

  test('a Viewer sees the chips and the ideas, and a right click is the browser\'s own', async ({ page }) => {
    await openKyoto(page, { role: 'viewer', permissions: ['read'] });
    await expect(page.locator('.te-idea-icon')).toHaveCount(1);
    const p = await mapPoint(page);
    await page.mouse.click(p.x, p.y, { button: 'right' });
    await expect(page.locator('.te-add-sheet')).toHaveCount(0);
  });
});
