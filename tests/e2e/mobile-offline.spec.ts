import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedOut } from './fixtures/mockKeycloak';

/**
 * Package H (P3 + WP4): the service worker is installed from EVERY page, the app shell pages open offline as
 * themselves (not as the landing page), and map tiles never reach CacheStorage (OSM tile policy).
 *
 * Needs a PRODUCTION build (the worker is registered only when import.meta.env.PROD), like qa-sw.spec.ts:
 *   cd frontend && npm run build && npm run preview     (or E2E_BASE_URL on a built copy)
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test mobile-offline --project=mobile
 */

// The real worker is the point of this spec: opt back in (the mobile project blocks it on WebKit, see playwright.config.ts).
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'allow' });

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

test.describe('service worker, offline shell and tiles', () => {
  test.beforeEach(async ({ page, browserName }) => {
    test.fixme(browserName === 'webkit', 'Playwright WebKit cannot emulate offline for a worker-served page: setOffline + goto/reload fails with an internal WebKit error even for the precached shell (DEVICE-CHECKLIST: offline on Safari)');
    const prod = await isProdBuild(page);
    test.fixme(!prod && !process.env.CI, 'needs a production build (npm run build && npm run preview)');
    expect(prod, 'sw.js must be the built service worker').toBe(true);
    await mockApi(page);
    await mockKeycloakLoggedOut(page);
    // A tiny transparent PNG for tiles: the request is made (and counted), nothing leaves the machine.
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
    await page.route(/tile\.openstreetmap\.org/, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: png }));
  });

  test('landing straight on the dashboard installs the worker (it used to be main.ts only)', async ({ page }) => {
    await page.goto('dashboard.html');
    await controlled(page);
    const keys = await page.evaluate(() => caches.keys());
    expect(keys.filter((k) => k.startsWith('tplan-'))).toHaveLength(1);
  });

  test('offline: dashboard and trip open their own shell, never the landing page', async ({ page, context }) => {
    await page.goto('index.html');
    await controlled(page);
    // Wait for the install to finish storing the shell pages, not for a fixed time.
    await expect.poll(async () => (await cachedUrls(page)).filter((u) => /\/(dashboard|trip|trip-edit|profile)\.html$/.test(u)).length)
      .toBe(4);

    await context.setOffline(true);
    for (const path of ['dashboard.html', 'trip.html?tripId=1']) {
      await page.goto(path);
      await expect(page.locator('#main-content')).toHaveCount(1);
      await expect(page.locator('#landing-hero'), `${path} must not fall back to the landing page`).toHaveCount(0);
    }
    await expect(page.locator('#trip-card')).toHaveCount(1);
    await context.setOffline(false);
  });

  test('offline: a city comes back from the cache quickly and with its map', async ({ page, context }) => {
    await page.goto('index.html');
    await controlled(page);
    await expect.poll(async () => (await cachedUrls(page)).some((u) => u.endsWith('/tokyo.html'))).toBe(true);
    await context.setOffline(true);
    const started = Date.now();
    await page.goto('tokyo.html');
    await expect(page.locator('h1')).toHaveText('Tokyo');
    // Target is < 1 s on a quiet machine; the assertion is wider because CI shares CPUs.
    expect(Date.now() - started).toBeLessThan(5000);
    await expect(page.locator('.leaflet-marker-icon').first()).toBeVisible();
    await context.setOffline(false);
  });

  test('no OpenStreetMap tile or Nominatim answer is ever stored in CacheStorage', async ({ page }) => {
    const tileRequests: string[] = [];
    page.on('request', (r) => { if (/tile\.openstreetmap\.org/.test(r.url())) tileRequests.push(r.url()); });
    await page.goto('tokyo.html');
    await controlled(page);
    await page.goto('tokyo.html'); // controlled load: tiles now pass through the page the worker controls
    await expect(page.locator('.leaflet-tile-loaded').first()).toBeVisible();
    expect(tileRequests.length, 'the map did request tiles').toBeGreaterThan(0);
    const urls = await cachedUrls(page);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.filter((u) => /openstreetmap\.org/.test(u))).toEqual([]);
  });
});
