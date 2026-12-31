import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { openNew } from './fixtures/editorHelpers';
import { forceDirectCreate } from './fixtures/directCreate';
import { audit, MIN_TARGET, MIN_INPUT_FONT } from './fixtures/mobile';

/**
 * Creating a trip: a form the person can submit must never end in an unexplained 422 (a real
 * POST /api/trips answered 422 in 2 ms with no reason). The dashboard modal and the guided editor
 * validate with the API's rules, mark the field, keep the typed values, and map a server 422's
 * `issues` onto the fields. Hermetic (mocked Keycloak + API).
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test trip-create-validation --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

const json = (status: number, body: unknown) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** Answer the next POST /trips with a 422 carrying `issues` (like the real validator), then fall through to the mock. */
async function rejectNextCreate(page: Page, issues: Array<{ path: string; message: string; code?: string; params?: Record<string, unknown> }>, status = 422): Promise<void> {
  let used = false;
  await page.route('**/api/trips', (route) => {
    if (used || route.request().method() !== 'POST') return route.fallback();
    used = true;
    return route.fulfill(json(status, { success: false, error: 'Validation failed', code: 'validation_error', issues }));
  });
}

const trips = (calls: Array<{ method: string; path: string }>) => calls.filter((c) => c.method === 'POST' && c.path === '/trips');

test.describe('dashboard create-trip modal', () => {
  async function openModal(page: Page) {
    await mockKeycloakLoggedIn(page);
    const calls = await mockApi(page, { trips: [] });
    await stubMapThirdParty(page);
    await page.goto('dashboard.html');
    await page.locator('#empty-state-create-btn').click(); // empty list: the one create action is inside the empty state
    await expect(page.locator('#create-trip-overlay')).toBeVisible();
    return calls;
  }
  const submit = (page: Page) => page.locator('#create-trip-form [type="submit"]').click();

  test('a 5-digit year (mobile date picker) is explained on the date, focused, nothing sent', async ({ page }) => {
    const calls = await openModal(page);
    await page.locator('#trip-name').fill('Japan 2027');
    await page.getByRole('button', { name: 'Pick dates' }).click();
    await page.locator('#trip-start').fill('20260-10-13');
    await submit(page);
    await expect(page.locator('#trip-start')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#trip-start-error')).toContainText('four digits');
    await expect(page.locator('#trip-start')).toBeFocused();
    await expect(page.locator('#trip-start')).toHaveAttribute('aria-describedby', 'trip-start-error');
    await expect(page.locator('#trip-name')).toHaveValue('Japan 2027');
    expect(trips(calls)).toHaveLength(0);
  });

  test('whitespace-only name is refused instead of creating a blank trip', async ({ page }) => {
    const calls = await openModal(page);
    await page.locator('#trip-name').fill('   ');
    await submit(page);
    // REF-03: with no place chosen, a blank name is asked for on the destination field ("Choose where you are going, or type a name").
    await expect(page.locator('#trip-dest-error')).toContainText('Choose where you are going');
    await expect(page.locator('#trip-dest')).toBeFocused();
    expect(trips(calls)).toHaveLength(0);
  });

  test('end before start is refused on the end date; fixing it sends exactly one trip', async ({ page }) => {
    const calls = await openModal(page);
    await page.locator('#trip-name').fill('Japan');
    await page.getByRole('button', { name: 'Pick dates' }).click();
    await page.locator('#trip-start').fill('2026-10-13');
    await page.locator('#trip-end').fill('2026-10-01');
    await submit(page);
    await expect(page.locator('#trip-end-error')).toContainText('cannot end before it starts');
    await expect(page.locator('#trip-end')).toBeFocused();
    expect(trips(calls)).toHaveLength(0);

    await page.locator('#trip-end').fill('2026-10-20');
    await expect(page.locator('#trip-end')).not.toHaveAttribute('aria-invalid', 'true');
    await submit(page);
    await page.waitForURL(/trip-edit\.html\?tripId=99/);
    expect(trips(calls)).toHaveLength(1);
    expect(trips(calls)[0]).toMatchObject({ body: { name: 'Japan', start_date: '2026-10-13', end_date: '2026-10-20', is_public: false } });
  });

  test('equal dates are accepted (single-day trip)', async ({ page }) => {
    const calls = await openModal(page);
    await page.locator('#trip-name').fill('Day trip');
    await page.getByRole('button', { name: 'Pick dates' }).click();
    await page.locator('#trip-start').fill('2026-05-01');
    await page.locator('#trip-end').fill('2026-05-01');
    await submit(page);
    await page.waitForURL(/trip-edit\.html\?tripId=99/);
    expect(trips(calls)).toHaveLength(1);
  });

  test('a server 422 with issues marks those fields in plain language and keeps every typed value', async ({ page }) => {
    await forceDirectCreate(page);
    const calls = await openModal(page);
    await rejectNextCreate(page, [
      { path: 'start_date', code: 'invalid_string', params: { validation: 'date' }, message: 'Invalid date' },
      { path: 'end_date', code: 'date_order', message: 'end_date must be on or after start_date' },
    ]);
    await page.locator('#trip-name').fill('Japan');
    // N-03 (ad490fe0): the optional description folds behind "Add a description"; a person taps it first.
    await page.locator('#trip-description-add').click();
    await page.locator('#trip-description').fill('Spring');
    await page.getByRole('button', { name: 'Pick dates' }).click();
    await page.locator('#trip-start').fill('2026-05-01');
    await page.locator('#trip-end').fill('2026-05-09');
    await submit(page);
    await expect(page.locator('#trip-start-error')).toHaveText('Enter a valid start date.');
    await expect(page.locator('#trip-end-error')).toHaveText('The trip cannot end before it starts.');
    await expect(page.locator('#trip-start')).toBeFocused();
    await expect(page.locator('#create-trip-error')).toBeHidden();
    await expect(page.locator('#trip-name')).toHaveValue('Japan');
    await expect(page.locator('#trip-description')).toHaveValue('Spring');
    await expect(page.locator('#create-trip-form [type="submit"]')).toBeEnabled();
    expect(trips(calls)).toHaveLength(0); // answered by the 422 stub, never reached the mock store

    // The same form can be sent again (the stub only rejected once).
    await submit(page);
    await page.waitForURL(/trip-edit\.html\?tripId=99/);
    expect(trips(calls)).toHaveLength(1);
  });

  test('a 422 whose issues name no field falls back to "Check the name and the dates."', async ({ page }) => {
    await forceDirectCreate(page);
    await openModal(page);
    await rejectNextCreate(page, [{ path: 'is_public', message: 'Expected boolean, received string' }]);
    await page.locator('#trip-name').fill('Japan');
    await submit(page);
    await expect(page.locator('#create-trip-error')).toHaveText('Check the name and the dates.');
  });

  test('429 says to slow down, a dropped connection says to check it', async ({ page }) => {
    await forceDirectCreate(page);
    await openModal(page);
    await rejectNextCreate(page, [], 429);
    await page.locator('#trip-name').fill('Japan');
    await submit(page);
    // WP-03: the shared rate-limit sentence (no Retry-After from this stub), and what was typed is kept.
    await expect(page.locator('#create-trip-error')).toContainText('Too many requests. Wait a moment and try again.');
    await expect(page.locator('#create-trip-error')).toContainText('What you typed is kept.');

    await page.route('**/api/trips', (route) => (route.request().method() === 'POST' ? route.abort('failed') : route.fallback()));
    await submit(page);
    await expect(page.locator('#create-trip-error')).toContainText('Check your connection');
    await expect(page.locator('#trip-name')).toHaveValue('Japan');
  });
});

test.describe('guided editor: create trip', () => {
  test('a 5-digit year is refused inline with no request', async ({ page }) => {
    const store = await openNew(page);
    await page.locator('#trip-name').fill('Japan');
    await page.locator('#trip-start-date').fill('20260-10-13');
    await page.locator('#metadata-save-btn').click();
    await expect(page.locator('#trip-start-date')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#trip-start-date-error')).toContainText('four digits');
    await expect(page.locator('#trip-start-date')).toBeFocused();
    expect(store.writes()).toEqual([]);
  });

  test('end before start is refused inline', async ({ page }) => {
    const store = await openNew(page);
    await page.locator('#trip-name').fill('Japan');
    await page.locator('#trip-start-date').fill('2026-10-13');
    await page.locator('#trip-end-date').fill('2026-10-01');
    await page.locator('#metadata-save-btn').click();
    await expect(page.locator('#trip-end-date-error')).toContainText('cannot end before it starts');
    expect(store.writes()).toEqual([]);
  });

  test('a server 422 with issues is shown on the field, not as one generic sentence', async ({ page }) => {
    const store = await openNew(page);
    await rejectNextCreate(page, [{ path: 'end_date', code: 'date_order', message: 'end_date must be on or after start_date' }]);
    await page.locator('#trip-name').fill('Japan');
    await page.locator('#trip-start-date').fill('2026-05-01');
    await page.locator('#trip-end-date').fill('2026-05-09');
    await page.locator('#metadata-save-btn').click();
    await expect(page.locator('#trip-end-date-error')).toHaveText('The trip cannot end before it starts.');
    await expect(page.locator('#trip-end-date')).toBeFocused();
    await expect(page.locator('#metadata-error')).toBeHidden();
    await expect(page.locator('#trip-name')).toHaveValue('Japan');
    await expect(page.locator('#metadata-save-btn')).toBeEnabled();

    await page.locator('#metadata-save-btn').click();
    await expect(page).toHaveURL(/tripId=/);
    expect(store.writes('POST').filter((c) => c.path === '/trips')).toHaveLength(1);
  });

  test('a 422 on the cover link opens "More options" on that field', async ({ page }) => {
    await openNew(page);
    await rejectNextCreate(page, [{ path: 'cover_image_url', message: 'Invalid url' }]);
    await page.locator('#trip-name').fill('Japan');
    await page.locator('#metadata-save-btn').click();
    await expect(page.locator('#trip-cover')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#trip-cover')).toBeVisible();
    await expect(page.locator('#trip-cover')).toBeFocused();
  });

  test('a 422 with no mappable issue falls back to the short sentence; 429 and a dropped connection keep theirs', async ({ page }) => {
    await openNew(page);
    await rejectNextCreate(page, [{ path: 'is_public', message: 'Expected boolean' }]);
    await page.locator('#trip-name').fill('Japan');
    await page.locator('#metadata-save-btn').click();
    await expect(page.locator('#metadata-error')).toHaveText('Check the name and the dates.');

    await rejectNextCreate(page, [], 429);
    await page.locator('#metadata-save-btn').click();
    await expect(page.locator('#metadata-error')).toContainText('too quickly');

    await page.route('**/api/trips', (route) => (route.request().method() === 'POST' ? route.abort('failed') : route.fallback()));
    await page.locator('#metadata-save-btn').click();
    await expect(page.locator('#metadata-error')).toContainText('Check your connection');
  });
});

for (const width of [375, 390]) {
  test.describe(`error UI at ${width}px`, () => {
    test.use({ viewport: { width, height: Math.round(width * 2.05) }, hasTouch: true, isMobile: true });

    test('modal with every inline error: no sideways scroll, 44px targets, 16px fields', async ({ page }) => {
      await mockKeycloakLoggedIn(page);
      await mockApi(page, { trips: [] });
      await page.goto('dashboard.html');
      await page.locator('#empty-state-create-btn').click();
      await page.getByRole('button', { name: 'Pick dates' }).click();
      await page.locator('#trip-start').fill('20260-10-13');
      await page.locator('#create-trip-form [type="submit"]').click();
      await expect(page.locator('#trip-dest-error')).toBeVisible(); // REF-03: a blank name is asked for on the destination
      await expect(page.locator('#trip-start-error')).toBeVisible();

      const r = await audit(page);
      expect(r.hscroll, 'horizontal scroll').toBeNull();
      const modal = (o: { el: string }) => /#(trip-|create-trip)/.test(o.el);
      expect(r.smallInputs.filter(modal), `fields under ${MIN_INPUT_FONT}px`).toEqual([]);
      expect(r.smallTargets.filter(modal), `targets under ${MIN_TARGET}px`).toEqual([]);
      expect(r.clipped.filter(modal)).toEqual([]);
      // The error text is inside the dialog, not cut off.
      const box = (await page.locator('#trip-start-error').boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    });

    test('editor create form with a date error: no sideways scroll', async ({ page }) => {
      await openNew(page);
      await page.locator('#trip-name').fill('Japan');
      await page.locator('#trip-start-date').fill('20260-10-13');
      await page.locator('#metadata-save-btn').click();
      await expect(page.locator('#trip-start-date-error')).toBeVisible();
      const r = await audit(page);
      expect(r.hscroll).toBeNull();
    });
  });
}
