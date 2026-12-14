import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { routeOwnerTrip, routePublicTrip } from './fixtures/mockTripView';
import { openEditor } from './fixtures/editorHelpers';
import { mobileTrip } from './fixtures/mobileScreens';
import { LONG_NOTE, PRINT_SLUG, lisbonPortoTrip, sharedLisbonPortoTrip } from './fixtures/printTrip';

/**
 * Print as a deliverable (UX v4, V4-08): the trip page and the editor print the plan laid out for paper, not the app.
 * Chromium print emulation (`emulateMedia`) plus `page.pdf()`; hermetic (mocked Keycloak, API and tiles).
 * Real printers and the print dialogs of Safari and Firefox are not covered (docs/design/ux-redesign-v4/V4-08-print.md).
 *
 *   npm run build --workspace=frontend && npm run preview --workspace=frontend
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test print --project=chromium
 *
 * No picture baseline: visual-baselines.md allows baselines only from the CI workflow and fixes the set of screens; the
 * PDF pages are checked by text, structure and page count instead.
 */

// Blocked: a registered worker answers fetches itself, past the page.route mocks (a flaky "Couldn't reach the server" on the second page).
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });

/** Number of pages of a PDF made by Chromium (page objects are `/Type /Page`, the tree is `/Type /Pages`). */
const pageCount = (pdf: Buffer): number => (pdf.toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;

async function openTripPage(page: Page, trip: unknown, url: string): Promise<void> {
  await mockKeycloakLoggedIn(page);
  await mockApi(page);
  await stubMapThirdParty(page);
  await routeOwnerTrip(page, trip);
  await page.goto(url);
  await expect(page.locator('#overview-cities .city-card, .legend-item').first()).toBeVisible();
}

/** What a person would see on paper: nothing interactive and none of the app chrome. */
async function expectNoChrome(page: Page): Promise<void> {
  await expect(page.locator('nav:visible, travel-nav:visible, bottom-nav:visible')).toHaveCount(0);
  await expect(page.locator('button:visible')).toHaveCount(0);
  await expect(page.locator('select:visible')).toHaveCount(0);
  await expect(page.locator('input:visible, textarea:visible')).toHaveCount(0);
  await expect(page.locator('#map:visible, .leaflet-container:visible')).toHaveCount(0);
  await expect(page.locator('footer:visible')).toHaveCount(0);
}

test.describe('trip page in print', () => {
  test('overview: every city, times, full notes, hotel dates, one colour mark, no chrome, no "Added by you"', async ({ page }) => {
    await openTripPage(page, sharedLisbonPortoTrip(), 'trip.html?tripId=41');
    await page.emulateMedia({ media: 'print' });
    const doc = page.locator('.print-doc');
    await expect(doc).toBeVisible();
    await expectNoChrome(page);

    await expect(doc.locator('.pd-title')).toHaveText('Lisboa y Oporto, primavera');
    await expect(doc.locator('.pd-cities')).toHaveText('Lisboa · Oporto');
    await expect(doc.locator('.pd-city-name')).toHaveText(['Lisboa', 'Oporto']); // all cities, not the active tab only
    await expect(doc.locator('.pd-time', { hasText: '14:00' })).toBeVisible();
    await expect(doc.locator('.pd-note', { hasText: LONG_NOTE })).toBeVisible(); // not cut at 50 characters
    await expect(doc.locator('.pd-hotel').first()).toContainText('Hotel Avenida Palace');
    await expect(doc.locator('.pd-hotel').first()).toContainText('Check-in 10 Apr');
    await expect(doc.locator('.pd-hotel').first()).toContainText('Check-out 12 Apr');
    await expect(doc.locator('.pd-tag')).toHaveText(['Optional']); // the state is a word, not a colour
    await expect(doc.locator('.pd-meta')).toHaveText(['Added by Marta']); // others only; the viewer's own places say nothing
    await expect(doc).not.toContainText('Added by you');
    await expect(doc.locator('.pd-open')).toContainText(`trip.html?slug=${PRINT_SLUG}`);

    const logo = doc.locator('.pd-mark');
    await expect(logo).toBeVisible();
    expect(await logo.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);

    // Black on white, no coloured ink: every printed element is black or a grey (r = g = b).
    const colours = await doc.evaluate((root) => [...root.querySelectorAll('*')].map((n) => getComputedStyle(n).color));
    for (const c of colours) {
      const [r, g, b] = c.match(/\d+/g)!.map(Number);
      expect(r === g && g === b, c).toBe(true);
    }
    // Polled: the page colour is still easing out of the screen theme for a moment after the switch to print.
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(255, 255, 255)');
    // A row is never split by a page break.
    expect(await doc.locator('.pd-row').first().evaluate((n) => getComputedStyle(n).breakInside)).toBe('avoid');
  });

  test('the city view prints the whole trip too, and the PDF is 1-2 A4 pages', async ({ page }) => {
    await openTripPage(page, sharedLisbonPortoTrip(), 'trip.html?tripId=41&destIndex=0');
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('.print-doc .pd-city-name')).toHaveText(['Lisboa', 'Oporto']);
    await expectNoChrome(page);
    const pdf = await page.pdf({ format: 'A4', preferCSSPageSize: true });
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    const pages = pageCount(pdf);
    expect(pages).toBeGreaterThanOrEqual(1);
    expect(pages).toBeLessThanOrEqual(2);
  });

  test('a private trip has no "Open in TPlan" line; a public link prints its own address', async ({ page }) => {
    await openTripPage(page, lisbonPortoTrip({ is_public: false, public_slug: null }), 'trip.html?tripId=41');
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('.print-doc .pd-title')).toBeVisible();
    await expect(page.locator('.print-doc .pd-open')).toHaveCount(0);

    const shared = await page.context().newPage();
    await mockApi(shared);
    await stubMapThirdParty(shared);
    await routePublicTrip(shared, lisbonPortoTrip());
    await shared.goto(`trip.html?slug=${PRINT_SLUG}`);
    await shared.emulateMedia({ media: 'print' });
    await expect(shared.locator('.print-doc .pd-open')).toContainText(PRINT_SLUG);
    await expect(shared.locator('.print-doc .pd-meta')).toHaveCount(0);
  });

  test('Spanish: the words around the plan are Spanish', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('travelmap.locale', 'es'));
    await openTripPage(page, sharedLisbonPortoTrip(), 'trip.html?tripId=41');
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('.print-doc .pd-hotel').first()).toContainText('Entrada');
    await expect(page.locator('.print-doc .pd-hotel').first()).toContainText('Salida');
    await expect(page.locator('.print-doc .pd-open')).toContainText('Abrir en TPlan');
    await expect(page.locator('.print-doc .pd-meta', { hasText: 'Agregado por Marta' })).toBeVisible();
  });
});

test.describe('editor in print', () => {
  test('prints the plan, not the app: no navigation, map or controls; the same layout; 1-2 pages', async ({ page }) => {
    await openEditor(page, sharedLisbonPortoTrip({ id: 1 }), {}, '#route');
    await page.emulateMedia({ media: 'print' });
    const doc = page.locator('.print-doc');
    await expect(doc).toBeVisible();
    await expectNoChrome(page);
    await expect(page.locator('#save-status:visible, #te-tools:visible, .te-tabs:visible')).toHaveCount(0);
    await expect(doc.locator('.pd-title')).toHaveText('Lisboa y Oporto, primavera');
    await expect(doc.locator('.pd-city-name')).toHaveText(['Lisboa', 'Oporto']);
    await expect(doc.locator('.pd-time', { hasText: '16:30' })).toBeVisible();
    await expect(doc.locator('.pd-note', { hasText: LONG_NOTE })).toBeVisible();
    await expect(doc).not.toContainText('Added by you');
    const pdf = await page.pdf({ format: 'A4', preferCSSPageSize: true });
    expect(pageCount(pdf)).toBeLessThanOrEqual(2);
  });

  test('the document is rebuilt when printing starts (beforeprint)', async ({ page }) => {
    await openEditor(page, lisbonPortoTrip({ id: 1 }), {}, '#route');
    await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));
    await page.emulateMedia({ media: 'print' });
    await expect(page.locator('.print-doc .pd-title')).toHaveText('Lisboa y Oporto, primavera');
  });
});

test.describe('hints that are not on screen are not read aloud', () => {
  test('the pin hint and the undo bar are out of the accessibility tree until they show', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    const { mockTripStore } = await import('./fixtures/mockTripStore');
    await mockTripStore(page, { trips: [mobileTrip()] });
    await page.goto('trip-edit.html?tripId=1#city/11');
    const banner = page.locator('#te-pick-banner');
    const snack = page.locator('#te-snackbar');
    await expect(page.locator('#te-workspace')).toBeVisible();

    for (const hint of [banner, snack]) {
      await expect(hint).toBeHidden();
      await expect(hint).toHaveAttribute('aria-hidden', 'true');
      await expect(hint).toHaveAttribute('inert', '');
    }
    const idle = await page.locator('body').ariaSnapshot();
    expect(idle).not.toContain('drop a pin');
    expect(idle).not.toContain('Undo');
    // The save status is the one live region left for the bar.
    await expect(page.locator('#save-status')).toHaveAttribute('role', 'status');

    await page.locator('#pick-pin').click();
    await expect(banner).toBeVisible();
    await expect(banner).not.toHaveAttribute('aria-hidden', 'true');
    await expect(banner).not.toHaveAttribute('inert', '');
    await expect(page.locator('body')).toContainText('Click the map to drop a pin');
    await expect(page.locator('#pick-hint')).toBeVisible();

    await page.locator('#te-pick-cancel').click();
    await expect(banner).toBeHidden();
    await expect(banner).toHaveAttribute('aria-hidden', 'true');
    await expect(banner).toHaveAttribute('inert', '');
    // The plan's own pin button and hint follow the map's Cancel (they used to stay on, a live region saying a pin was wanted).
    await expect(page.locator('#pick-pin')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#pick-hint')).toBeHidden();
    await expect(page.locator('#pick-hint')).toHaveAttribute('aria-hidden', 'true');
    expect(await page.locator('body').ariaSnapshot()).not.toContain('drop a pin');
  });
});
