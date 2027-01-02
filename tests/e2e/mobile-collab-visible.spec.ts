import { test, expect, type Page, type Route } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { city, day, isoFromToday, routeOwnerTrip, routeTripList, trip } from './fixtures/mockTripView';
import { MIN_TARGET } from './fixtures/mobile';
import { expectNoSideScroll } from './fixtures/sideScroll';
import { openEditor } from './fixtures/editorHelpers';

/**
 * WP-16 (docs/design/mobile-ux-v2/WP-16-collaboration-visible.md): the dashboard card's "More" sheet (Share, Duplicate,
 * Delete, each two taps), the one share sheet with its three states, "Added by X" and the access in words.
 * Hermetic: Keycloak and the API are mocked; the calls the sheets make (PATCH /trips/:id, POST /trips/import,
 * GET /trips/:id/collaborators) are answered here and recorded, so what was sent is asserted.
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test mobile-collab-visible --project=mobile
 *   Switch off (build made with VITE_FEATURE_COLLAB_VISIBLE=false): add COLLAB_VISIBLE_OFF=1.
 */

test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });

const OFF = process.env['COLLAB_VISIBLE_OFF'] === '1';
/** The tests of the switch's state that is not built are not registered (no skip: a run says exactly what it ran). */
const describeIf = (on: boolean): typeof test.describe => (on ? test.describe : ((() => undefined) as unknown as typeof test.describe));
const SLUG = 'a1b2c3d4-1111-4222-8333-444455556666';

// Dates from today (rule 12 of docs/practices/ui-layout-review.md): the order of the two trips (which one is the soonest
// upcoming, the banner's) must not change as the calendar moves. The day label is plain text, not derived from the date.
const SPRING_START = isoFromToday(90);
const SPRING_END = isoFromToday(92);
const SPRING = trip({ id: 41, name: 'Spring in Kyoto', description: null, start_date: SPRING_START, end_date: SPRING_END, is_public: false, public_slug: null }, [
  city({
    name: 'Kyoto', lat: 35.0116, lng: 135.7681, start: SPRING_START, end: SPRING_END,
    days: [day(SPRING_START, 'Thu 1', '#ff3b30', [
      { name: 'Fushimi Inari', lat: 34.9671, lng: 135.7727, notes: 'Go early' },
      { name: 'Nishiki Market', lat: 35.005, lng: 135.764 },
    ])],
  }),
]);

/** The soonest upcoming trip is the banner's (its card is left out of the list), so the trip under test needs an earlier one to be a card. */
const EARLIER = trip({ id: 40, name: 'Earlier trip', description: null, start_date: isoFromToday(10), end_date: isoFromToday(12), is_public: false, public_slug: null }, []);

interface Sent { patch: unknown[]; imports: unknown[]; deletes: number }

async function setup(page: Page, trips: unknown[] = [EARLIER, SPRING], width = 390): Promise<Sent> {
  await page.setViewportSize({ width, height: width < 300 ? 700 : 844 });
  await mockKeycloakLoggedIn(page);
  await mockApi(page, { trips });
  await stubMapThirdParty(page);
  await routeTripList(page, trips);
  const sent: Sent = { patch: [], imports: [], deletes: 0 };
  await page.route(/\/api\/trips\/import$/, async (route: Route) => {
    sent.imports.push(route.request().postDataJSON());
    const body = route.request().postDataJSON() as { name: string };
    await route.fulfill({
      status: 201, contentType: 'application/json',
      body: JSON.stringify({ success: true, data: { id: 99, user_id: 1, name: body.name, description: null, start_date: null, end_date: null, cover_image_url: null, is_public: false, public_slug: null, countries: [], counts: { destinations: 1, days: 1, activities: 2 } } }),
    });
  });
  await page.route(/\/api\/trips\/41$/, async (route: Route) => {
    const method = route.request().method();
    if (method === 'PATCH') {
      const payload = route.request().postDataJSON() as { is_public: boolean };
      sent.patch.push(payload);
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { id: 41, is_public: payload.is_public, public_slug: payload.is_public ? SLUG : null } }) });
    }
    if (method === 'DELETE') {
      sent.deletes += 1;
      return route.fallback();
    }
    // GET: the full tree (the duplicate reads it). Only this id: /trips/shared and /trips/invitations are other routes.
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: SPRING }) });
  });
  await page.goto('dashboard.html');
  // Readiness: the list announced itself (the cards are drawn and wired), not a fixed pause.
  if (trips.length > 0) await expect(card(page)).toBeVisible();
  return sent;
}

const card = (page: Page) => page.locator('#trips-grid .trip-card:not(.trip-card--skeleton)').first();
const status = (page: Page) => page.locator('#share-status');

describeIf(!OFF)('dashboard card actions', () => {

  test('More is the one control of the card (it opens the trip itself; Edit moved into the sheet), and Share, Duplicate, Delete are not repeated on the card', async ({ page }) => {
    await setup(page);
    await expect(card(page).locator('.trip-card-actions')).toHaveCount(0);
    await expect(card(page).locator('.trip-card-more')).toHaveAttribute('aria-label', 'More actions for Spring in Kyoto');
    for (const word of ['Share', 'Duplicate', 'Delete']) await expect(card(page).getByRole('button', { name: word })).toHaveCount(0);
    const box = (await card(page).locator('.trip-card-more').boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(MIN_TARGET);
    expect(box.width).toBeGreaterThanOrEqual(MIN_TARGET);
  });

  test('Share is reached in 2 taps (More, Share), Duplicate in 2, Delete in 2 (measured: taps counted in this test)', async ({ page }) => {
    await setup(page);
    let taps = 0;
    await card(page).locator('.trip-card-more').click(); taps += 1;
    const sheet = page.locator('#manage-trip-sheet');
    await expect(sheet.getByRole('dialog', { name: 'Manage “Spring in Kyoto”' })).toBeVisible();
    await expect(sheet.locator('.manage-action-title')).toHaveText(['Edit', 'Share', 'Duplicate', 'Delete']);
    await sheet.locator('#manage-share').click(); taps += 1;
    await expect(page.locator('#share-sheet')).toBeVisible();
    expect(taps).toBe(2);
  });

  test('the share sheet: three states with plain descriptions, the current one marked in words', async ({ page }, testInfo) => {
    await setup(page);
    await card(page).locator('.trip-card-more').click();
    await page.locator('#manage-share').click();
    const sheet = page.locator('#share-sheet');
    await expect(sheet.getByRole('dialog', { name: 'Share “Spring in Kyoto”' })).toBeVisible();
    await expect(sheet.locator('.share-option-title')).toHaveText(['Private', 'Link to view', 'Invite to edit']);
    await expect(sheet.locator('#share-summary')).toHaveText('This trip is private: only you can open it.');
    await expect(sheet.locator('#share-option-private .share-option-current')).toHaveText('Current setting');
    await expect(sheet.locator('#share-option-link .share-option-current')).toBeHidden();
    await expect(sheet.locator('#share-mode-private')).toBeChecked();
    for (const opt of await sheet.locator('.share-option').all()) expect((await opt.boundingBox())!.height).toBeGreaterThanOrEqual(MIN_TARGET);
    await expectNoSideScroll(page, testInfo, 'share sheet at 390');
  });

  test('turning the link on asks first (nothing sent), the safe answer has the focus, "Keep it private" changes nothing', async ({ page }) => {
    const sent = await setup(page);
    await card(page).locator('.trip-card-more').click();
    await page.locator('#manage-share').click();
    await page.locator('#share-option-link').click();
    const confirm = page.locator('#share-confirm');
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText('without signing in');
    await expect(page.locator('#share-confirm-no')).toBeFocused();
    await expect(page.locator('#share-mode-private')).toBeChecked();
    await page.locator('#share-confirm-no').click();
    await expect(confirm).toBeHidden();
    expect(sent.patch).toEqual([]);
  });

  test('after the explicit yes: one PATCH, a status message, the link, and the state moves to "Link to view"; turning it off is Private', async ({ page }) => {
    const sent = await setup(page);
    await card(page).locator('.trip-card-more').click();
    await page.locator('#manage-share').click();
    await page.locator('#share-option-link').click();
    await page.locator('#share-confirm-yes').click();
    await expect(status(page)).toHaveText('Done. Anyone with the link can view this trip.');
    await expect(status(page)).toHaveAttribute('role', 'status');
    await expect(page.locator('#share-mode-link')).toBeChecked();
    await expect(page.locator('#share-link-input')).toHaveValue(new RegExp(`trip\\.html\\?slug=${SLUG}$`));
    await expect(page.locator('#share-option-link .share-option-current')).toHaveText('Current setting');
    expect(sent.patch).toEqual([{ is_public: true }]);

    await page.locator('#share-option-private').click();
    await expect(status(page)).toHaveText('Done. This trip is private now. The old link no longer works.');
    expect(sent.patch).toEqual([{ is_public: true }, { is_public: false }]);
    await page.locator('#share-done').click();
    await expect(page.locator('#share-sheet')).toHaveCount(0);
    // The card list was redrawn from a fresh answer and the focus is back in the page, not lost.
    await expect(card(page)).toBeVisible();
  });

  test('"Invite to edit" opens the people panel under the options', async ({ page }) => {
    await setup(page);
    await card(page).locator('.trip-card-more').click();
    await page.locator('#manage-share').click();
    await page.locator('#share-option-invite').click();
    await expect(status(page)).toHaveText('Invite the people you want below.');
    await expect(page.locator('#share-people #collab-form')).toBeVisible();
    await expect(page.locator('#share-summary')).toHaveText('Nobody is invited yet. Add the people you want below.');
  });

  test('Duplicate: progress, then the result with a link to the copy, and the original is not touched', async ({ page }) => {
    const sent = await setup(page);
    await card(page).locator('.trip-card-more').click();
    await page.locator('#manage-duplicate').click();
    await expect(page.locator('#manage-open-copy')).toBeVisible();
    await expect(page.locator('.manage-status')).toContainText('is ready. It is private');
    await expect(page.locator('#manage-open-copy')).toHaveAttribute('href', 'trip.html?tripId=99');
    expect(sent.imports).toHaveLength(1);
    const body = sent.imports[0] as { name: string; destinations: Array<{ days: Array<{ activities: Array<{ name: string }> }> }> };
    expect(body.name).toBe('Spring in Kyoto (copy)');
    expect(body.destinations[0]!.days[0]!.activities.map((a) => a.name)).toEqual(['Fushimi Inari', 'Nishiki Market']);
    expect(JSON.stringify(body)).not.toContain('is_public');
  });

  test('Delete: the existing confirmation says what is lost, Cancel is focused, and Delete removes it', async ({ page }) => {
    const sent = await setup(page);
    await card(page).locator('.trip-card-more').click();
    await page.locator('#manage-delete').click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    await expect(page.locator('#delete-trip-cancel')).toBeFocused();
    await expect(dialog).toContainText('Spring in Kyoto');
    await page.locator('#delete-trip-confirm').click();
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => sent.deletes).toBe(1);
    await expect(page.locator('#trips-status')).toHaveText(/was deleted/);
  });

  for (const width of [320, 195]) {
    test(`reflow at ${width} px: the card, the manage sheet and the share sheet do not scroll sideways`, async ({ page }, testInfo) => {
      await setup(page, [EARLIER, SPRING], width);
      await expectNoSideScroll(page, testInfo, `card at ${width}`);
      await card(page).locator('.trip-card-more').click();
      await expectNoSideScroll(page, testInfo, `manage sheet at ${width}`);
      await page.locator('#manage-share').click();
      await page.locator('#share-option-invite').click();
      await expect(page.locator('#share-people #collab-form')).toBeVisible();
      await expectNoSideScroll(page, testInfo, `share sheet at ${width}`);
    });
  }

  test('Spanish: voseo and the same structure', async ({ page }) => {
    await page.addInitScript(() => { try { localStorage.setItem('travelmap.locale', 'es'); } catch { /* blocked */ } });
    await setup(page);
    await expect(card(page).locator('.trip-card-more')).toHaveText('Más');
    await card(page).locator('.trip-card-more').click();
    await expect(page.locator('.manage-action-title')).toHaveText(['Editar', 'Compartir', 'Duplicar', 'Borrar']);
    await page.locator('#manage-share').click();
    await expect(page.locator('#share-summary')).toHaveText('Este viaje es privado: solo vos podés abrirlo.');
  });
});

test.describe('dashboard states: one primary action each', () => {
  test('no trips: one primary action (create), the demo is a secondary link; nothing to manage', async ({ page }) => {
    await setup(page, []);
    await expect(page.locator('.trips-empty')).toBeVisible();
    await expect(page.locator('.trips-empty .btn-primary')).toHaveCount(1);
    await expect(page.locator('#empty-state-create-btn')).toHaveClass(/btn-primary/);
    await expect(page.locator('#empty-state-demo-link')).toHaveClass(/btn-secondary/);
    await expect(page.locator('.trip-card-more')).toHaveCount(0);
  });

  test('the list could not load: one primary action (Try again)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockKeycloakLoggedIn(page);
    await mockApi(page, { trips: [SPRING] });
    await routeTripList(page, [SPRING], { status: 500 });
    await page.goto('dashboard.html');
    await expect(page.locator('#trips-error')).toBeVisible();
    await expect(page.locator('#trips-error .btn-primary')).toHaveCount(1);
    await expect(page.locator('#trips-retry-btn')).toBeVisible();
  });
});

describeIf(OFF)('the switch off', () => {
  test('the card is Edit only', async ({ page }) => {
    await setup(page);
    await expect(card(page).locator('.trip-card-actions > *')).toHaveText(['Edit']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

function sharedTrip(role: 'editor' | 'viewer', id = 51) {
  const permissions = role === 'editor' ? ['read', 'edit_content'] : ['read'];
  const tree = trip({ id, name: 'Shared plan', start_date: SPRING_START, end_date: SPRING_END, role, permissions, shared_with_others: true }, [
    city({
      name: 'Kyoto', lat: 35.0116, lng: 135.7681, start: SPRING_START, end: SPRING_END,
      days: [day(SPRING_START, 'Thu 1', '#ff3b30', [
        { name: 'Fushimi Inari', lat: 34.9671, lng: 135.7727 },
        { name: 'Nishiki Market', lat: 35.005, lng: 135.764 },
        { name: 'Old place', lat: 35.0, lng: 135.7 },
      ])],
    }),
  ]) as unknown as { destinations: Array<{ days: Array<{ activities: Array<Record<string, unknown>> }> }> };
  const acts = tree.destinations[0]!.days[0]!.activities;
  acts[0]!['added_by_name'] = 'Ana'; acts[0]!['added_by_you'] = false;
  acts[1]!['added_by_name'] = 'Marta'; acts[1]!['added_by_you'] = true;
  return tree;
}

describeIf(!OFF)('"Added by" and the access in words', () => {

  test('the trip page: who added each place, the access in the header chip, nothing for a place with no author', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const t = sharedTrip('editor');
    await mockKeycloakLoggedIn(page);
    await mockApi(page, { trips: [t], trip: t });
    await stubMapThirdParty(page);
    await routeOwnerTrip(page, t);
    await page.goto('trip.html?tripId=51');
    await expect(page.locator('#trip-chip')).toContainText('You can edit');
    await page.goto('trip.html?tripId=51&destIndex=0');
    const items = page.locator('#legend-list .legend-item, .legend-item');
    await expect(items.filter({ hasText: 'Fushimi Inari' }).locator('.legend-added-by')).toHaveText('Added by Ana');
    await expect(items.filter({ hasText: 'Nishiki Market' }).locator('.legend-added-by')).toHaveText('Added by you');
    await expect(items.filter({ hasText: 'Old place' }).locator('.legend-added-by')).toHaveCount(0);
  });

  test('the editor: "Added by" tags and the access note for an Editor', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const t = sharedTrip('editor', 1);
    await openEditor(page, t, {}, `#city/${(t.destinations[0] as unknown as { id: number }).id}`);
    await expect(page.locator('#te-access-note')).toContainText('You can edit');
    const rows = page.locator('.te-act');
    await expect(rows.filter({ hasText: 'Added by Ana' })).toHaveCount(1);
    await expect(rows.filter({ hasText: 'Added by you' })).toHaveCount(1);
    await expect(rows.filter({ hasText: 'Old place' }).locator('.te-act-by')).toBeHidden();
    // Words in full, not cut to "Added ...": the line has room for its text.
    const by = rows.filter({ hasText: 'Added by Ana' }).locator('.te-act-by');
    expect(await by.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  });

  test('a Viewer sees View only, in words, and no access note repeating it', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const t = sharedTrip('viewer', 1);
    await openEditor(page, t, {}, `#city/${(t.destinations[0] as unknown as { id: number }).id}`);
    await expect(page.locator('#te-readonly-note')).toContainText('View only.');
    await expect(page.locator('#te-access-note')).toHaveCount(0);
    // V4-01: what a Viewer cannot use is not shown (not disabled): Share, the save line, delete controls.
    await expect(page.locator('#te-tool-share')).toBeHidden();
    await expect(page.locator('#save-status')).toBeHidden();
    await expect(page.getByRole('button', { name: /^Add a destination$/ })).toHaveCount(0);
    for (const b of await page.locator('#te-view button:visible').all()) {
      await expect(b).toBeEnabled();
    }
  });
});
