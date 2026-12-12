import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { mockTripStore, emptyTrip } from './fixtures/mockTripStore';
import { openEditor, saved } from './fixtures/editorHelpers';
import { destinationRow } from './fixtures/apiRows';
import { staleTripStatus } from './fixtures/contracts';
import { mobileTrip } from './fixtures/mobileScreens';

/**
 * The transport legs (`/trips/:id/transits`) are modelled by the stateful fake backend (mockTripStore), with the statuses and
 * rules of backend/src/routes/trips.ts. Until WP-00 the fake answered 599 `mock_unmodelled` to every one of them, so the audit
 * of mobile UX phase 2 could not time U70 (add a leg) and U71 (edit or remove one): docs/design/mobile-ux-v2/research/01, section 5.
 *
 * (Password change, ownership transfers and invitations were already modelled: password-change.spec.ts and collab-fakes.spec.ts
 * prove them, so nothing is added for those.) Hermetic.
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test transit-fake --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

const HOST = 'http://localhost:5173/PruebaMapJapan/host.html';
const API = 'http://localhost:8787/api';

async function host(page: Page): Promise<void> {
  await page.route(HOST, (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>host</title>' }));
  await page.goto(HOST);
}

async function call(page: Page, method: string, path: string, data?: unknown, ifMatch?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  return page.evaluate(async ({ url, method, data, ifMatch }) => {
    const headers: Record<string, string> = { 'content-type': 'application/json', authorization: 'Bearer x' };
    if (ifMatch) headers['if-match'] = ifMatch;
    const res = await fetch(url, { method, headers, body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  }, { url: `${API}${path}`, method, data, ifMatch });
}

/** A trip with two stops (ids 11 and 12) and no legs. */
const twoStops = () => emptyTrip({
  destinations: [
    { ...destinationRow({ id: 11, trip_id: 1, city_name: 'Tokyo', start_date: '2026-02-22', end_date: '2026-02-24', lat: 35.68, lng: 139.76, order_index: 0 }), hotel: null, days: [] },
    { ...destinationRow({ id: 12, trip_id: 1, city_name: 'Kyoto', start_date: '2026-02-24', end_date: '2026-02-27', lat: 35.01, lng: 135.76, order_index: 1 }), hotel: null, days: [] },
  ],
});

test.describe('the fake backend models the transit routes', () => {
  test('create, list, read inside the trip, update with If-Match, delete: statuses and bodies of the real routes', async ({ page }) => {
    await host(page);
    const store = await mockTripStore(page, { trips: [twoStops()] });

    const created = await call(page, 'POST', '/trips/1/transits', {
      from_destination_id: 11, to_destination_id: 12, mode: 'train', carrier: 'JR Central', number: 'Hikari 503',
      depart_at: '2026-02-24T09:30', arrive_at: '2026-02-24T11:45', price_minor: 14500, price_currency: 'JPY',
    });
    expect(created.status).toBe(201);
    const leg = created.body['data'] as Record<string, unknown>;
    // Times come back the way the database reads them (a space, with seconds); version starts at 1.
    expect(leg).toMatchObject({ trip_id: 1, mode: 'train', depart_at: '2026-02-24 09:30:00', arrive_at: '2026-02-24 11:45:00', price_minor: 14500, version: 1 });
    const id = leg['id'] as number;

    const list = await call(page, 'GET', '/trips/1/transits');
    expect(list.status).toBe(200);
    expect((list.body['data'] as unknown[]).length).toBe(1);

    const trip = await call(page, 'GET', '/trips/1');
    expect(((trip.body['data'] as Record<string, unknown>)['transits'] as unknown[]).length).toBe(1);

    const patched = await call(page, 'PATCH', `/trips/1/transits/${id}`, { carrier: 'JR West' }, '"1"');
    expect(patched.status).toBe(200);
    expect(patched.body['data']).toMatchObject({ carrier: 'JR West', version: 2 });

    // Somebody else saved first: the version the client saw ("1") is stale now.
    const stale = await call(page, 'PATCH', `/trips/1/transits/${id}`, { carrier: 'Late' }, '"1"');
    expect(stale.status).toBe(staleTripStatus);
    expect(stale.body).toMatchObject({ code: 'stale_trip' });

    const gone = await call(page, 'DELETE', `/trips/1/transits/${id}`);
    expect(gone.status).toBe(200);
    expect(gone.body).toMatchObject({ success: true, message: 'Transit deleted' });
    expect((await call(page, 'DELETE', `/trips/1/transits/${id}`)).status).toBe(404);
    expect((await call(page, 'PATCH', `/trips/1/transits/${id}`, { carrier: 'x' })).status).toBe(404);
    expect(((await call(page, 'GET', '/trips/1/transits')).body['data'] as unknown[]).length).toBe(0);
    expect(store.violations).toEqual([]);
  });

  test('bad bodies are 422 like the real validators', async ({ page }) => {
    await host(page);
    await mockTripStore(page, { trips: [twoStops()] });
    const ok = { from_destination_id: 11, to_destination_id: 12, mode: 'train' };
    const post = (extra: Record<string, unknown>) => call(page, 'POST', '/trips/1/transits', { ...ok, ...extra });
    expect((await post({ mode: 'teleport' })).status, 'unknown mode').toBe(422);
    expect((await post({ to_destination_id: 11 })).status, 'a leg joins two different stops').toBe(422);
    expect((await post({ to_destination_id: 99 })).status, 'both stops belong to this trip').toBe(422);
    expect((await post({ depart_at: '2026-02-24T11:45', arrive_at: '2026-02-24T09:30' })).status, 'arrival not before departure').toBe(422);
    expect((await post({ depart_at: '24/02/2026 09:30' })).status, 'times are local YYYY-MM-DDTHH:MM').toBe(422);
    expect((await post({ price_minor: 100 })).status, 'amount without currency').toBe(422);
    expect((await post({ price_currency: 'JPY' })).status, 'currency without amount').toBe(422);
    expect((await post({ price_minor: 100, price_currency: 'JPY' })).status, 'amount and currency together').toBe(201);
    const id = ((await call(page, 'GET', '/trips/1/transits')).body['data'] as Array<{ id: number }>)[0]!.id;
    expect((await call(page, 'PATCH', `/trips/1/transits/${id}`, {})).status, 'PATCH needs one field').toBe(422);
    expect((await call(page, 'PATCH', `/trips/1/transits/${id}`, { to_destination_id: 11 })).status, 'PATCH keeps the stops different').toBe(422);
  });

  test('a verb the real route does not have is still refused as unmodelled', async ({ page }) => {
    await host(page);
    const store = await mockTripStore(page, { trips: [twoStops()], allowUnmodelled: true });
    expect((await call(page, 'PUT', '/trips/1/transits/5', {})).status).toBe(599);
    expect((await call(page, 'GET', '/trips/1/transits/5')).status).toBe(599);
    expect(store.violations.length).toBe(2);
  });
});

test.describe('the editor adds, keeps and removes a leg against the fake', () => {
  test('Add transport saves a leg (POST /transits), it survives a reload, and Remove deletes it', async ({ page }) => {
    const store = await openEditor(page, mobileTrip(), {}, '#route');
    await expect(page.locator('.te-transit')).toHaveCount(0);
    await page.locator('.te-transit-add').first().click();
    await expect(page.locator('.te-transit')).toHaveCount(1);
    // V4-04: a new leg is a draft, nothing is sent until it has content.
    expect(store.writes('POST').filter((c) => /\/trips\/1\/transits$/.test(c.path))).toHaveLength(0);
    await page.locator('.te-transit input[name="transit-number"]').fill('IC 540');
    await expect.poll(() => store.writes('POST').filter((c) => /\/trips\/1\/transits$/.test(c.path)).length).toBe(1);
    await saved(page);
    expect(store.trips[0]!.transits).toHaveLength(1);

    await page.reload();
    await expect(page.locator('.te-transit')).toHaveCount(1);

    await expect(page.locator('.te-transit-cancel')).toBeHidden();
    await page.locator('.te-transit .btn-danger').click();
    // Removing is undoable: the DELETE is sent when the undo window closes (7 s).
    await expect.poll(() => store.writes('DELETE').filter((c) => /\/transits\/\d+$/.test(c.path)).length, { timeout: 12_000 }).toBe(1);
    await expect(page.locator('.te-transit')).toHaveCount(0);
    expect(store.violations).toEqual([]);
  });

  test('abandoning a new transport (Cancel, or Done with nothing typed) leaves no record behind', async ({ page }) => {
    const store = await openEditor(page, mobileTrip(), {}, '#route');
    const posts = () => store.writes('POST').filter((c) => /\/trips\/1\/transits$/.test(c.path)).length;
    await page.locator('.te-transit-add').first().click();
    await expect(page.locator('.te-transit')).toHaveCount(1);
    await page.locator('.te-transit-cancel').click();
    await expect(page.locator('.te-transit')).toHaveCount(0);
    await page.locator('.te-transit-add').first().click();
    await page.locator('.te-transit-edit').click(); // Done with nothing typed
    await expect(page.locator('.te-transit')).toHaveCount(0);
    await page.reload(); // leaving the page flushes anything buffered
    await expect(page.locator('.te-transit')).toHaveCount(0);
    expect(posts()).toBe(0);
    expect(store.trips[0]!.transits ?? []).toHaveLength(0);
  });
});
