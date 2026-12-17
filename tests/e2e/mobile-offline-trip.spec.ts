import { test, expect, type BrowserContext, type Page, type Route } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn, mockKeycloakLoggedOut } from './fixtures/mockKeycloak';
import { mockOpenMeteo } from './fixtures/mockOpenMeteo';
import { stubMapThirdParty, TILE_ROUTE } from './fixtures/mockThirdParty';
import { japanTrip, routeOwnerTrip } from './fixtures/mockTripView';
import { MIN_TARGET } from './fixtures/mobile';

/**
 * WP-10 (mobile UX phase 2): "Save for the trip" and the offline trip. The trip page keeps the whole trip on the phone
 * (itinerary and notes, exchange rates, the weather forecast, and the page's own files through the service worker), says
 * when it was saved and how big it is, offers to install the app AFTER a save, and, without a connection, opens the saved
 * trip from a cold start with its map as a plain background plus "Open in Maps" (WP-12 option A).
 *
 * Needs a PRODUCTION build and the real service worker, like mobile-offline-cold.spec.ts (read its header, and the
 * `goOffline` note: context.setOffline alone does not stop the worker's own requests in CI):
 *   VITE_API_URL=http://localhost:8787/api VITE_KEYCLOAK_URL=http://localhost:8080 npm run build --workspace=frontend
 *   npm run preview --workspace=frontend
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test mobile-offline-trip --project=mobile
 * With a build made with VITE_FEATURE_OFFLINE_TRIP=false add OFFLINE_TRIP_FEATURE_OFF=1: the switch's other state is asserted.
 * The offline specs mean something on Chromium only (WebKit's offline emulation does not reach the worker the same way).
 */

test.use({ storageState: { cookies: [], origins: [] } });

const OFF = process.env['OFFLINE_TRIP_FEATURE_OFF'] === '1';
const TRIP_URL = 'trip.html?tripId=11';
const BUDGET = { base_currency: 'EUR', rates: [{ currency: 'JPY', rate_e8: 650_000, as_of: '2027-01-01' }, { currency: 'USD', rate_e8: 92_000_000, as_of: '2027-01-01' }] };

async function isProdBuild(page: Page): Promise<boolean> {
  const res = await page.request.get('sw.js');
  const body = await res.text();
  return res.ok() && !body.includes('__BUILD_VERSION__');
}

/** Resolves when this page is controlled by the worker (reloading once if it registered after load). */
async function controlled(page: Page): Promise<void> {
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect
    .poll(async () => {
      if (await page.evaluate(() => !!navigator.serviceWorker.controller)) return true;
      await page.reload();
      return page.evaluate(() => !!navigator.serviceWorker.controller);
    }, { timeout: 20_000 })
    .toBe(true);
}

/** Every URL in every cache of this origin. */
async function cachedUrls(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const out: string[] = [];
    for (const name of await caches.keys()) out.push(...(await (await caches.open(name)).keys()).map((r) => r.url));
    return out;
  });
}

async function installWorker(page: Page): Promise<void> {
  await mockApi(page);
  await mockKeycloakLoggedOut(page);
  await page.goto('index.html');
  await controlled(page);
  await expect
    .poll(async () => (await cachedUrls(page)).filter((u) => /\/(dashboard|trip|trip-edit|profile)\.html$/.test(u)).length)
    .toBe(4);
}

/** The files "Save for the trip" asks the worker for: the list stamped into sw.js, relative to the app's base. */
async function saveList(page: Page): Promise<string[]> {
  const sw = await (await page.request.get('sw.js')).text();
  const found = /const SAVE_ASSETS = (\[[^\]]*\])/.exec(sw);
  expect(found, 'sw.js carries the SAVE_ASSETS list').not.toBeNull();
  return (JSON.parse(found![1]!) as string[]).map((f) => f.replace(/^\.\//, ''));
}

const countCached = async (page: Page, files: string[]): Promise<number> => {
  const urls = await cachedUrls(page);
  return files.filter((f) => urls.some((u) => u.endsWith(`/${f}`))).length;
};

/** Delete every file of the save list from the caches, twice in a row quiet (a late cache.put must not sneak back in). */
async function evictSaveList(page: Page, files: string[]): Promise<void> {
  let quiet = 0;
  await expect
    .poll(async () => {
      const left = await page.evaluate(async (list) => {
        let remaining = 0;
        for (const name of await caches.keys()) {
          const cache = await caches.open(name);
          for (const req of await cache.keys()) {
            if (list.some((f) => new URL(req.url).pathname.endsWith(`/${f}`))) {
              await cache.delete(req, { ignoreVary: true });
              remaining++;
            }
          }
        }
        return remaining;
      }, files);
      quiet = left === 0 ? quiet + 1 : 0;
      return quiet;
    }, { timeout: 15_000 })
    .toBeGreaterThanOrEqual(2);
}

/** See mobile-offline-cold.spec.ts: offline for real means the worker's own network requests fail too. */
const ASSET_REQUESTS = /\/assets\/[^/]+\.(js|css)(\?.*)?$/;
const failRequest = (route: Route) => route.abort('internetdisconnected');
async function goOffline(context: BrowserContext): Promise<void> {
  await context.setOffline(true);
  await context.route(ASSET_REQUESTS, failRequest);
}
async function goOnline(context: BrowserContext): Promise<void> {
  await context.unroute(ASSET_REQUESTS, failRequest);
  await context.setOffline(false);
}

/** A page of the signed-in owner with the trip, its rates and the weather mocked; the worker already controls it. */
async function ownerPage(context: BrowserContext, options: { saveStatus?: number } = {}): Promise<Page> {
  const page = await context.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await mockKeycloakLoggedIn(page);
  await mockApi(page);
  await stubMapThirdParty(page);
  await mockOpenMeteo(page);
  await page.route(/\/api\/trips\/11\/budget$/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: BUDGET }) }));
  await routeOwnerTrip(page, japanTrip(), options.saveStatus ? { status: options.saveStatus } : {});
  return page;
}

/** What Save wrote, read the way another page of the app would. */
async function savedRecord(page: Page): Promise<null | { key: string; savedAt: number; dataBytes: number; files: { count: number; bytes: number } | null; budget: { rates: unknown[] } | null; weather: Record<string, unknown>; trip: { name: string; destinations: unknown[] } }> {
  return page.evaluate(
    () =>
      new Promise((resolve) => {
        const req = indexedDB.open('travelmap-offline');
        req.onerror = () => resolve(null);
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('saved')) return resolve(null);
          const all = db.transaction('saved').objectStore('saved').getAll();
          all.onsuccess = () => { db.close(); resolve((all.result[0] as never) ?? null); };
          all.onerror = () => resolve(null);
        };
      }),
  );
}

/**
 * The page has loaded everything it loads by itself (the map code at its idle moment, the lazy widgets): going offline
 * before that makes a lazy chunk fail, and the app's own preload-error recovery reloads the page, which is not what a
 * spec about the panel wants to measure.
 */
async function settled(page: Page): Promise<void> {
  await expect(page.locator('#overview-cities .city-card')).toHaveCount(5);
  await expect(page.locator('#map.leaflet-container')).toBeVisible({ timeout: 15_000 });
  await page.waitForLoadState('networkidle');
}

const status = (page: Page) => page.locator('#offline-trip-status');
const save = (page: Page) => page.locator('#offline-trip-save');

if (OFF) {
  test.describe('VITE_FEATURE_OFFLINE_TRIP=false: the trip page is as before', () => {
    test('no Save panel, no install hook, no offline map note, the worker is never asked', async ({ page }) => {
      await mockApi(page);
      await mockKeycloakLoggedIn(page);
      await stubMapThirdParty(page);
      await routeOwnerTrip(page, japanTrip());
      await page.goto(TRIP_URL);
      await expect(page.locator('#overview-cities .city-card')).toHaveCount(5);
      await expect(page.locator('#offline-trip')).toBeHidden();
      await expect(page.locator('#offline-trip-save')).toBeHidden();
      // A hold-back of the browser's install bar would be a visible change: with the switch off nothing listens.
      const prevented = await page.evaluate(() => {
        const e = new Event('beforeinstallprompt', { cancelable: true });
        window.dispatchEvent(e);
        return e.defaultPrevented;
      });
      expect(prevented).toBe(false);
    });
  });
} else {
  test.describe('Save for the trip (production build, real service worker)', () => {
    test.beforeEach(async ({ page, browserName }) => {
      // Needs the real worker AND mocks on the same pages: Playwright's WebKit applies no route to a page the worker controls
      // (docs/design/mobile-ux-v2/DEVICE-CHECKLIST.md, "Lo que WebKit local ya cubre y lo que no"), so the mocked trip, rates and
      // Keycloak never answer. Not a product defect; the save/offline flow on Safari is a DEVICE-CHECKLIST row.
      test.fixme(browserName === 'webkit', 'Playwright WebKit cannot mock the network of a page controlled by a service worker; device-only (DEVICE-CHECKLIST: Save for the trip)');
      const prod = await isProdBuild(page);
      test.fixme(!prod && !process.env.CI, 'needs a production build (npm run build && npm run preview)');
      expect(prod, 'sw.js must be the built service worker').toBe(true);
    });

    test('the panel is on the page once, at the end of the page, with a 44 px button and no copy in the header or the bottom bar', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.goto(TRIP_URL);
      await expect(trip.locator('#overview-cities .city-card')).toHaveCount(5);
      const panel = trip.locator('#offline-trip');
      await expect(panel).toBeVisible();
      await expect(panel.getByRole('heading', { name: 'Use it without a connection' })).toBeVisible();
      await expect(save(trip)).toHaveText('Save for the trip');
      await expect(save(trip)).toHaveAttribute('aria-disabled', 'false');
      // Owner decision (device pass 2026-11-19): the panel is at the END of the page, so it does not push the countdown and the map down.
      expect(await trip.evaluate(() => window.scrollY)).toBe(0);
      expect(
        await trip.evaluate(() => {
          const panel = document.getElementById('offline-trip')!;
          const content = document.getElementById('trip-content') ?? document.getElementById('overview-cities')!;
          return Boolean(content.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING);
        }),
        'the panel comes after the trip content in the page',
      ).toBe(true);
      await save(trip).scrollIntoViewIfNeeded();
      const box = (await save(trip).boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(MIN_TARGET);
      expect(box.width).toBeGreaterThanOrEqual(MIN_TARGET);
      // Principle 9: the action exists once on the whole screen.
      await expect(trip.getByRole('button', { name: 'Save for the trip' })).toHaveCount(1);
      await expect(trip.locator('travel-nav, bottom-nav').getByText('Save for the trip')).toHaveCount(0);
      // Nothing is asked of the person on load: no install offer, no prompt.
      await expect(trip.locator('#offline-trip-install')).toBeHidden();
      await trip.screenshot({ path: test.info().outputPath('panel-idle.png') });
    });

    test('Save: says what it is doing, then "Saved for offline: today at ... (size)", with what it kept', async ({ page, context }, info) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.goto(TRIP_URL);
      await expect(trip.locator('#overview-cities .city-card')).toHaveCount(5);
      const list = await saveList(trip);
      expect(list.length).toBeGreaterThan(10);
      // On request only: the install did not cache the trip page's files, and the page itself only the ones it ran.
      const before = await countCached(trip, list);
      expect(before, 'some files of the save list are not in the cache until Save asks for them').toBeLessThan(list.length);

      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline: today at .+ \([\d.,\s]+ (?:KB|MB)\)$/, { timeout: 30_000 });
      await expect(trip.locator('#offline-trip-detail')).toHaveText('Includes the itinerary and notes, 2 exchange rates, the forecasts for 5 cities and the app files to open it without a connection.');
      await expect(save(trip)).toHaveText('Update saved copy');
      await expect(trip.locator('#offline-trip-remove')).toHaveText('Remove saved copy');
      await expect(trip.locator('#offline-trip-remove-note')).toContainText('Removes the copy kept on this device');
      await expect(trip.locator('#offline-trip-error')).toHaveText('');

      const record = await savedRecord(trip);
      expect(record).not.toBeNull();
      expect(record!.key).toBe('test-user-id/11');
      expect(record!.trip.name).toBe('Japan 2027');
      expect(record!.trip.destinations).toHaveLength(5);
      expect(record!.budget!.rates).toHaveLength(2);
      expect(Object.keys(record!.weather)).toHaveLength(5);
      expect(record!.files!.count).toBe(list.length);
      // Nothing secret is stored: no token anywhere in the record.
      expect(JSON.stringify(record)).not.toMatch(/Bearer|access_token|refresh_token|eyJ[A-Za-z0-9_-]{20,}/);
      expect(await countCached(trip, list), 'every file of the save list is in the cache').toBe(list.length);
      info.annotations.push({ type: 'cached-before-save', description: `${before} of ${list.length}` });
      info.annotations.push({ type: 'saved-data-bytes', description: String(record!.dataBytes) });
      info.annotations.push({ type: 'saved-file-bytes', description: String(record!.files!.bytes) });
      info.annotations.push({ type: 'saved-file-count', description: String(record!.files!.count) });
      info.annotations.push({ type: 'status', description: (await status(trip).textContent()) ?? '' });
      await trip.screenshot({ path: test.info().outputPath('panel-saved.png') });
    });

    test('ACCEPTANCE: after saving, the trip opens from a cold start with no connection and shows the whole itinerary (before: the "not available offline" guard)', async ({ page, context }) => {
      await installWorker(page);
      const list = await saveList(page);

      // BEFORE: the precondition of D-04, built on purpose: the phone does not hold this page's own files.
      await goOffline(context); // first: with no network the worker cannot put the files back
      await evictSaveList(page, list);
      const before = await ownerPage(context);
      await before.goto(TRIP_URL);
      await expect(before.locator('#boot-guard')).toBeVisible({ timeout: 4000 });
      await expect(before.locator('#overview-cities .city-card')).toHaveCount(0);
      await before.close();

      // Online again: open the trip, take away every file of the list (the page keeps running from memory) and Save.
      await goOnline(context);
      const trip = await ownerPage(context);
      await trip.goto(TRIP_URL);
      await settled(trip);
      await evictSaveList(page, list);
      expect(await countCached(page, list)).toBe(0);
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });
      expect(await countCached(page, list), 'Save put every file back').toBe(list.length);
      await trip.close();

      // AFTER: a page that never ran, no network, the same cold start.
      await goOffline(context);
      const after = await ownerPage(context);
      const started = Date.now();
      await after.goto(TRIP_URL);
      await expect(after.locator('#overview-cities .city-card')).toHaveCount(5, { timeout: 10_000 });
      test.info().annotations.push({ type: 'cold-offline-open-ms', description: String(Date.now() - started) });
      await expect(after.locator('#boot-guard')).toHaveCount(0);
      await expect(after.locator('#trip-title')).toHaveText('Japan 2027');
      await expect(after.locator('#trip-offline-banner p')).toHaveText(/^Saved copy from today at .+ - offline$/);
      expect(await after.evaluate(() => navigator.onLine)).toBe(false);
      await after.screenshot({ path: test.info().outputPath('cold-offline-after.png') });
      // The notes are in the copy: open a city and read a place with its note.
      await after.goto('trip.html?tripId=11&destIndex=0');
      await expect(after.locator('#trip-title')).toHaveText('Tokyo');
      await expect(after.locator('#legend-grid')).toContainText('Imperial Palace');
      await expect(after.locator('#legend-grid')).toContainText('Walk the east gardens');
      // Saving needs a connection: said in words, and the saved state is still shown.
      await expect(status(after)).toContainText('Saved for offline: today at');
      await expect(status(after)).toContainText('You are offline. Connect to save or update the copy.');
      await expect(save(after)).toHaveAttribute('aria-disabled', 'true');
      await goOnline(context);
    });

    test('offline: the map is "not available" in words, the markers stay on a plain background, Open in Maps hands each city to the phone, and no tile is asked for', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.goto(TRIP_URL);
      await expect(trip.locator('#overview-cities .city-card')).toHaveCount(5);
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });

      await goOffline(context);
      const off = await ownerPage(context);
      const tiles: string[] = [];
      off.on('request', (r) => { if (/tile\.openstreetmap\.org/.test(r.url())) tiles.push(r.url()); });
      await off.goto(TRIP_URL);
      const note = off.locator('#view-overview .offline-map-note');
      await expect(note).toBeVisible({ timeout: 15_000 });
      await expect(note.getByRole('heading', { name: 'Map not available offline' })).toBeVisible();
      await expect(note).toContainText("device's maps app");
      const places = note.locator('.offline-map-place');
      await expect(places).toHaveCount(5);
      await expect(places.first().locator('.offline-map-place-name')).toHaveText('Tokyo');
      const link = places.nth(1).getByRole('link', { name: 'Open in Maps: Kyoto' });
      await expect(link).toHaveText('Open in Maps');
      await expect(link).toHaveAttribute('href', 'https://www.google.com/maps/search/?api=1&query=Kyoto%2C%20Japan');
      const ios = await off.evaluate(() => /iPhone|iPad/.test(navigator.userAgent));
      await expect(places.nth(1).getByRole('link', { name: 'Open in Apple Maps: Kyoto' })).toHaveCount(ios ? 1 : 0);
      for (const l of await places.locator('a').all()) expect((await l.boundingBox())!.height).toBeGreaterThanOrEqual(MIN_TARGET);
      // The markers are still there, on a plain background, with the OpenStreetMap credit kept.
      await expect(off.locator('#map.map-no-tiles')).toBeVisible();
      await expect(off.locator('#map .leaflet-marker-icon')).toHaveCount(5);
      await expect(off.locator('#map .leaflet-tile')).toHaveCount(0);
      await expect(off.locator('#map .leaflet-control-attribution')).toContainText('OpenStreetMap');
      expect(tiles, 'no tile request offline').toEqual([]);
      await off.screenshot({ path: test.info().outputPath('offline-map-overview.png') });

      // A city: the note offers the city, the places are listed under the map with their own links.
      await off.goto('trip.html?tripId=11&destIndex=1');
      const cityNote = off.locator('#view-city .offline-map-note');
      await expect(cityNote).toBeVisible({ timeout: 15_000 });
      await expect(cityNote.locator('a')).toHaveCount(ios ? 2 : 1);
      await expect(off.locator('#city-map-slot .leaflet-marker-icon').first()).toBeVisible();
      await expect(off.locator('#legend-grid')).toContainText('Fushimi Inari');
      // The saved forecast is shown with its age, not as live weather.
      await off.locator('#trip-weather').scrollIntoViewIfNeeded();
      await expect(off.locator('#trip-weather .weather-saved')).toHaveText(/^Forecast saved today at .+\. It may be out of date\.$/, { timeout: 15_000 });
      await goOnline(context);
    });

    test('back online the offline map is drawn again with its tiles, and the copy gives way to the server', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.goto(TRIP_URL);
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });
      await goOffline(context);
      const off = await ownerPage(context);
      await off.goto(TRIP_URL);
      await expect(off.locator('#view-overview .offline-map-note')).toBeVisible({ timeout: 15_000 });
      await goOnline(context);
      await off.evaluate(() => window.dispatchEvent(new Event('online')));
      await expect(off.locator('.offline-map-note')).toHaveCount(0);
      await expect(off.locator('#map .leaflet-tile').first()).toBeAttached({ timeout: 15_000 });
    });

    test('a slow server with a saved copy: the copy is shown after the wait, says so, and the server\'s answer replaces it', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.goto(TRIP_URL);
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });

      const slow = await context.newPage();
      await mockKeycloakLoggedIn(slow);
      await mockApi(slow);
      await stubMapThirdParty(slow);
      await mockOpenMeteo(slow);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      await routeOwnerTrip(slow, japanTrip());
      await slow.route(/\/api\/trips\/11$/, async (route) => { await gate; await route.fallback(); });
      await slow.goto(TRIP_URL);
      await expect(slow.locator('#trip-offline-banner p')).toHaveText(/^Saved copy from today at .+ - the server is slow, updating when it answers$/, { timeout: 15_000 });
      await expect(slow.locator('#overview-cities .city-card')).toHaveCount(5);
      release();
      await expect(slow.locator('#trip-offline-banner')).toHaveCount(0, { timeout: 15_000 });
      await expect(slow.locator('#overview-cities .city-card')).toHaveCount(5);
    });

    test('Remove says what it deletes and Undo brings it back; the saved copy is gone from IndexedDB in between', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.goto(TRIP_URL);
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });
      await trip.locator('#offline-trip-remove').tap();
      await expect(status(trip)).toHaveText('Saved copy removed from this device. The trip is still in your account.');
      expect(await savedRecord(trip)).toBeNull();
      await expect(save(trip)).toHaveText('Save for the trip');
      await expect(trip.locator('#offline-trip-undo')).toBeFocused();
      await trip.locator('#offline-trip-undo').tap();
      await expect(status(trip)).toContainText('Saved copy restored.');
      expect(await savedRecord(trip)).not.toBeNull();
    });

    test('a failed save says what happened and what to do, stores nothing, and Try again works', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.goto(TRIP_URL);
      await expect(trip.locator('#overview-cities .city-card')).toHaveCount(5);
      // The server stops answering for the save only (the page already has the trip).
      await trip.route(/\/api\/trips\/11$/, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ success: false, error: 'down' }) }));
      await save(trip).tap();
      await expect(trip.locator('#offline-trip-error')).toHaveText('The server did not answer, so nothing was saved. Try again in a moment.', { timeout: 15_000 });
      await expect(save(trip)).toHaveText('Try again');
      expect(await savedRecord(trip)).toBeNull();
      await trip.unroute(/\/api\/trips\/11$/);
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });
      await expect(trip.locator('#offline-trip-error')).toHaveText('');
    });

    test('saving without a connection is said, not attempted', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.goto(TRIP_URL);
      await settled(trip);
      await context.setOffline(true);
      await expect(save(trip)).toHaveAttribute('aria-disabled', 'true');
      await expect(status(trip)).toHaveText('You are offline. Connect to save or update the copy.');
      await save(trip).tap({ force: true }); // an aria-disabled button is not "enabled" for Playwright; a finger can still land on it
      await expect(status(trip)).toHaveText('You are offline. Connect to save or update the copy.');
      expect(await savedRecord(trip)).toBeNull();
      await context.setOffline(false);
      await expect(save(trip)).toHaveAttribute('aria-disabled', 'false');
    });

    test('the install offer comes only after a save: a button on Android, the 3-step guide on iPhone, nothing when installed', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.goto(TRIP_URL);
      await expect(trip.locator('#overview-cities .city-card')).toHaveCount(5);
      const ios = await trip.evaluate(() => /iPhone|iPad/.test(navigator.userAgent));
      if (!ios) {
        // What Chromium on Android does by itself: an event the page keeps.
        const held = await trip.evaluate(() => {
          const e = new Event('beforeinstallprompt', { cancelable: true });
          Object.assign(e, { prompt: async () => { (window as unknown as { __prompted: number }).__prompted = ((window as unknown as { __prompted?: number }).__prompted ?? 0) + 1; }, userChoice: Promise.resolve({ outcome: 'accepted' }) });
          window.dispatchEvent(e);
          return e.defaultPrevented;
        });
        expect(held, 'the browser\'s own install bar is held back').toBe(true);
      }
      await expect(trip.locator('#offline-trip-install')).toBeHidden(); // on load: nothing asked
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });
      const offer = trip.locator('#offline-trip-install');
      await expect(offer).toBeVisible();
      await expect(offer.getByRole('heading', { name: 'Add the app to your home screen' })).toBeVisible();
      if (ios) {
        await expect(offer.locator('li')).toHaveText(['Tap the Share button in Safari.', 'Choose "Add to Home Screen".', 'Open the app from your home screen.']);
        await offer.getByRole('button', { name: 'Got it' }).tap();
        await expect(offer).toBeHidden();
        await trip.reload();
        await save(trip).tap();
        await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });
        await expect(offer, 'not asked again after "Got it"').toBeHidden();
      } else {
        const install = offer.getByRole('button', { name: 'Install the app' });
        expect((await install.boundingBox())!.height).toBeGreaterThanOrEqual(MIN_TARGET);
        await install.tap();
        await expect(status(trip)).toContainText('App installed.');
        expect(await trip.evaluate(() => (window as unknown as { __prompted?: number }).__prompted)).toBe(1);
        await expect(offer).toBeHidden();
      }
    });

    test('already installed (standalone): no install offer after a save', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.addInitScript(() => {
        const real = window.matchMedia.bind(window);
        window.matchMedia = (q: string) => (/display-mode:\s*standalone/.test(q) ? ({ ...real(q), matches: true } as MediaQueryList) : real(q));
      });
      await trip.goto(TRIP_URL);
      await expect(trip.locator('#overview-cities .city-card')).toHaveCount(5);
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });
      await expect(trip.locator('#offline-trip-install')).toBeHidden();
    });

    test('Spanish: the panel, the status line and the offline note in the Argentine register', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.addInitScript(() => window.localStorage.setItem('travelmap.locale', 'es'));
      await trip.goto(TRIP_URL);
      await expect(trip.locator('#overview-cities .city-card')).toHaveCount(5);
      await expect(save(trip)).toHaveText('Guardar para el viaje');
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Guardado para usar sin conexión: hoy a las .+ \([\d.,\s]+ (?:KB|MB)\)$/, { timeout: 30_000 });
      await expect(trip.locator('#offline-trip-remove')).toHaveText('Quitar la copia guardada');
      await goOffline(context);
      const off = await ownerPage(context);
      await off.addInitScript(() => window.localStorage.setItem('travelmap.locale', 'es'));
      await off.goto(TRIP_URL);
      await expect(off.locator('#trip-offline-banner p')).toHaveText(/^Copia guardada hoy a las .+ - sin conexión$/, { timeout: 15_000 });
      await expect(off.locator('.offline-map-note h3')).toHaveText('Mapa no disponible sin conexión', { timeout: 15_000 });
      await goOnline(context);
    });

    test('reflow: no horizontal scroll at 320 and 195 px, every control at least 44 px', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.goto(TRIP_URL);
      await expect(trip.locator('#overview-cities .city-card')).toHaveCount(5);
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });
      for (const width of [320, 195]) {
        await trip.setViewportSize({ width, height: 700 });
        const overflow = await trip.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow, `${width}px`).toBeLessThanOrEqual(0);
        for (const id of ['offline-trip-save', 'offline-trip-remove']) {
          const box = (await trip.locator(`#${id}`).boundingBox())!;
          expect(box.height, `${id} at ${width}px`).toBeGreaterThanOrEqual(MIN_TARGET);
        }
      }
    });

    test('the dark theme keeps the panel readable (state is in words)', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      await trip.emulateMedia({ colorScheme: 'dark' });
      await trip.goto(TRIP_URL);
      await expect(trip.locator('#overview-cities .city-card')).toHaveCount(5);
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });
      await trip.screenshot({ path: test.info().outputPath('panel-dark.png') });
    });

    test('the worker never sees the API or a token: Save adds no request of the worker to the API', async ({ page, context }) => {
      await installWorker(page);
      const trip = await ownerPage(context);
      const seen: string[] = [];
      context.on('request', (r) => { if (r.serviceWorker() && /\/api\/|\/realms\//.test(r.url())) seen.push(r.url()); });
      await trip.goto(TRIP_URL);
      await save(trip).tap();
      await expect(status(trip)).toHaveText(/^Saved for offline/, { timeout: 30_000 });
      expect(seen, 'requests made by the worker to the API or the IdP').toEqual([]);
    });
  });

  test.describe('without the real worker (dev build or blocked)', () => {
    test('the panel shows and a save still keeps the data, saying the app files could not be cached', async ({ page, context }) => {
      const blocked = await context.newPage();
      await blocked.setViewportSize({ width: 390, height: 844 });
      await mockKeycloakLoggedIn(blocked);
      await mockApi(blocked);
      await stubMapThirdParty(blocked);
      await mockOpenMeteo(blocked);
      await blocked.route(/\/api\/trips\/11\/budget$/, (route) => route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ success: false, error: 'forbidden' }) }));
      await routeOwnerTrip(blocked, japanTrip());
      await blocked.route(TILE_ROUTE, (r) => r.abort());
      await blocked.addInitScript(() => {
        // A browser without a usable worker (a locked-down WebView): the save must not depend on it.
        Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true });
      });
      await blocked.goto(TRIP_URL);
      await expect(blocked.locator('#overview-cities .city-card')).toHaveCount(5);
      await save(blocked).tap();
      await expect(blocked.locator('#offline-trip-status')).toHaveText(/^Saved for offline/, { timeout: 30_000 });
      await expect(blocked.locator('#offline-trip-detail')).toContainText('no exchange rates');
      await expect(blocked.locator('#offline-trip-detail')).toContainText('no app files (the offline worker is not running yet: reload this page, then save again)');
      void page;
    });
  });
}
