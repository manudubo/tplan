import { test, expect, type Locator, type Page } from '@playwright/test';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { mockTripStore, emptyTrip, type TripStore } from './fixtures/mockTripStore';
import { destinationRow, dayRow, activityRow, bankPlaceRow, type BankPlaceRow } from './fixtures/apiRows';

/**
 * The place bank (docs/design/PLACE-BANK.md, migration 0039) on the Kyoto task of the audit (UX-03): 5 days, 3 places a
 * day. With the bank the city opens on "Ideas", every place is saved as an idea from the same search box (one text and
 * one tap each), and "Spread over the days" puts them on the 5 days in one press: 17 taps and 15 texts for this part,
 * against 20 taps and 15 texts today (a tap on a day chip before each of the last four days). Plus 4 taps and 1 text to create
 * the trip (dest-first dialog), that is 21 taps and 16 texts in all (24 and 16 before). The writes go through the fake
 * that follows the backend's If-Match and Idempotency-Key rules (fixtures/mockTripStore.ts, contracts/api-preconditions.json).
 *
 * ESCRITO, SIN CORRER: no browser on the machine where it was written. Needs a frontend built with the switch ON (it is off
 * by default), served by `vite preview`:
 *   cd frontend && VITE_FEATURE_PLACE_BANK=true CSP_ALLOW_MISSING_ORIGINS=true npx vite build && npx vite preview --port 5173
 *   cd tests && PLACE_BANK_BUILD=1 SKIP_REAL_AUTH=1 npx playwright test place-bank --project=chromium
 * Without PLACE_BANK_BUILD=1 the spec is marked fixme, so a normal build never runs it against the switch being off.
 *
 * Round 5 (the "Round 5" describe below, ESCRITO, SIN CORRER as well): the spread has an Undo, so its schedule calls leave once
 * the undo window (8 s) closes; an idea is edited (PATCH with If-Match); a place goes back to the ideas (one POST .../to-bank
 * with If-Match and Idempotency-Key); an idea is dragged onto a day tab with the mouse; with two cities each shows its own ideas
 * and those of the whole trip.
 */
test.fixme(process.env.PLACE_BANK_BUILD !== '1', 'needs a build with VITE_FEATURE_PLACE_BANK=true');
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });

const PLACES = [
  'Kiyomizu-dera', 'Sannenzaka', 'Yasaka Shrine', 'Gion Shirakawa', 'Pontocho', 'Nishiki Market', 'Nijo Castle', 'Kyoto Imperial Palace',
  'Ginkaku-ji', 'Philosopher Path', 'Nanzen-ji', 'Arashiyama Bamboo Grove', 'Tenryu-ji', 'Togetsukyo Bridge', 'Kurama-dera',
];

/** A trip with Kyoto from 1 to 5 March, no days and no places yet: what the create dialog leaves. */
const kyotoTrip = () => emptyTrip({
  start_date: '2026-03-01', end_date: '2026-03-05',
  destinations: [{ ...destinationRow({ id: 11, trip_id: 1, city_name: 'Kyoto', country: 'Japan', start_date: '2026-03-01', end_date: '2026-03-05', lat: 35.0116, lng: 135.7681 }), hotel: null, days: [] }],
});

async function openKyoto(page: Page): Promise<TripStore> {
  await mockKeycloakLoggedIn(page);
  await stubMapThirdParty(page);
  // The geocoder finds nothing: each place is taken as typed, so the count does not depend on the fake's gazetteer.
  const store = await mockTripStore(page, { trips: [kyotoTrip()], geocode: 'empty' });
  await page.goto('trip-edit.html?tripId=1#city/11');
  await expect(page.locator('#te-workspace')).toBeVisible();
  return store;
}

test.describe('place bank: the Kyoto task', () => {
  test('15 places as ideas, then spread over the 5 days in one press: 17 taps and 15 texts', async ({ page }) => {
    const store = await openKyoto(page);
    const keys: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && /\/bank(\/\d+\/schedule)?$/.test(new URL(r.url()).pathname)) keys.push(r.headers()['idempotency-key'] ?? '');
    });
    let taps = 0;
    let texts = 0;
    const tap = async (l: Locator): Promise<void> => { taps += 1; await l.click(); };
    const type = async (l: Locator, text: string): Promise<void> => { texts += 1; await l.fill(text); };

    // A trip without places opens on the bank, and the add box says where a place goes.
    const toggle = page.locator('#place-bank-toggle');
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('label[for="act-search"]')).toHaveText('Add to ideas');

    const search = page.locator('#act-search');
    await tap(search);
    for (const name of PLACES) {
      await type(search, name);
      const option = page.locator('#act-search-list [role="option"]').first();
      await expect(option).toBeVisible();
      await tap(option);
      await expect(page.locator('#place-bank-list .te-bank-name').last()).toHaveText(name);
      await expect(search).toBeFocused(); // the next place is typed right away
    }
    await expect(toggle).toHaveText(`Ideas (${PLACES.length})`);

    await tap(page.locator('#place-bank-spread'));
    await expect(page.locator('#place-bank-list .te-bank-item')).toHaveCount(0);
    await expect(page.locator('#day-chips [data-date] .te-day-count')).toHaveText(['3', '3', '3', '3', '3']);
    expect({ taps, texts }).toEqual({ taps: 17, texts: 15 });

    // What reached the server: 15 ideas, then 5 days and 15 schedules; every create and schedule with its own key.
    // Round 5: the schedules wait for the spread's undo window (8 s) to close.
    await expect.poll(() => store.writes('POST').filter((c) => /\/bank\/\d+\/schedule$/.test(c.path)).length, { timeout: 15_000 }).toBe(15);
    const posts = store.writes('POST');
    expect(posts.filter((c) => /\/trips\/1\/bank$/.test(c.path))).toHaveLength(15);
    expect(posts.filter((c) => /\/days$/.test(c.path))).toHaveLength(5);
    expect(keys.filter(Boolean)).toHaveLength(30);
    expect(new Set(keys).size).toBe(30);
    expect(store.trips[0]!.bank ?? []).toHaveLength(0);
    expect(store.trips[0]!.destinations[0]!.days.map((d) => d.activities.length)).toEqual([3, 3, 3, 3, 3]);
  });

  test('keyboard only: Move to a day..., Escape closes it, a day moves the idea and the focus goes to the next one', async ({ page }) => {
    await openKyoto(page);
    const search = page.locator('#act-search');
    for (const name of ['Nanzen-ji', 'Ginkaku-ji']) {
      await search.fill(name);
      // The options come after the search answers (the geocoder finds nothing here, so the one option is "add as typed"):
      // an arrow pressed before then has nothing to move to, as for a person who presses it before the list is there.
      await expect(page.locator('#act-search-list .place-option--free')).toBeVisible();
      await search.press('ArrowDown');
      await page.keyboard.press('Enter');
      await expect(page.locator('#place-bank-list .te-bank-name').last()).toHaveText(name);
    }
    const move = page.locator('#place-bank-list [data-role="bank-move"]').first();
    await move.focus();
    await page.keyboard.press('Enter');
    await expect(move).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(move).toHaveAttribute('aria-expanded', 'false');
    await expect(move).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter'); // the second day
    await expect(page.locator('#place-bank-list .te-bank-name')).toHaveText(['Ginkaku-ji']);
    await expect(page.locator('#place-bank-list [data-role="bank-move"]').first()).toBeFocused();
    await expect(page.locator('#day-chips [data-date="2026-03-02"] .te-day-count')).toHaveText('1');
  });

  test('a Viewer sees the ideas and no button that changes them', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    const trip = { ...kyotoTrip(), role: 'viewer', permissions: ['read'], bank: [{ id: 61, trip_id: 1, name: 'Nanzen-ji' }] };
    await mockTripStore(page, { trips: [trip] });
    await page.goto('trip-edit.html?tripId=1#city/11');
    await expect(page.locator('#place-bank-list .te-bank-name')).toHaveText(['Nanzen-ji']);
    for (const sel of ['[data-role="bank-move"]', '[data-role="bank-remove"]', '[data-role="bank-edit"]', '[data-role="bank-grip"]', '#place-bank-spread']) await expect(page.locator(sel)).toBeHidden();
  });
});

test.describe('place bank: round 5', () => {
  const withIdeas = (bank: BankPlaceRow[], extra: Partial<ReturnType<typeof kyotoTrip>> = {}) => ({ ...kyotoTrip(), ...extra, bank });
  async function open(page: Page, trip: ReturnType<typeof kyotoTrip>, hash = '#city/11'): Promise<TripStore> {
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    const store = await mockTripStore(page, { trips: [trip], geocode: 'empty' });
    await page.goto(`trip-edit.html?tripId=1${hash}`);
    await expect(page.locator('#te-workspace')).toBeVisible();
    return store;
  }
  const idea = (id: number, name: string, over: Partial<BankPlaceRow> = {}): BankPlaceRow => bankPlaceRow({ id, trip_id: 1, name, version: 1, destination_id: null, ...over });

  test('the spread has one Undo: it says how many, puts every idea back and sends no schedule', async ({ page }) => {
    const store = await open(page, withIdeas([idea(61, 'Nanzen-ji'), idea(62, 'Ginkaku-ji'), idea(63, 'Kiyomizu-dera')]));
    await expect(page.locator('#place-bank-list .te-bank-name')).toHaveText(['Nanzen-ji', 'Ginkaku-ji', 'Kiyomizu-dera']);
    await page.locator('#place-bank-spread').click();
    await expect(page.locator('#te-snackbar')).toBeVisible();
    await expect(page.locator('#te-snackbar')).toContainText('Spread 3 places');
    await page.locator('#undo-btn').click();
    await expect(page.locator('#place-bank-list .te-bank-name')).toHaveText(['Nanzen-ji', 'Ginkaku-ji', 'Kiyomizu-dera']);
    await expect(page.locator('#te-snackbar')).toBeHidden();
    // The undone schedules were never queued; a later change goes out alone (it would close a pending spread first).
    await page.locator('[data-role="bank-remove"]').first().click();
    await expect.poll(() => store.writes('DELETE').filter((c) => /\/bank\/61$/.test(c.path)).length, { timeout: 15_000 }).toBe(1);
    expect(store.writes('POST').filter((c) => /\/schedule$/.test(c.path))).toHaveLength(0);
  });

  test('an idea is edited in place: one PATCH with If-Match, the new name shows', async ({ page }) => {
    const ifMatch: string[] = [];
    page.on('request', (r) => { if (r.method() === 'PATCH' && /\/bank\/61$/.test(new URL(r.url()).pathname)) ifMatch.push(r.headers()['if-match'] ?? ''); });
    const store = await open(page, withIdeas([idea(61, 'Nanzen-ji', { version: 2 })]));
    await page.locator('[data-role="bank-edit"]').click();
    await page.locator('[data-role="bank-name"]').fill('Nanzen-ji temple');
    await page.locator('[data-role="bank-notes"]').fill('Aqueduct');
    await page.locator('[data-role="bank-save"]').click();
    await expect(page.locator('#place-bank-list .te-bank-name')).toHaveText(['Nanzen-ji temple']);
    await expect.poll(() => store.writes('PATCH').length).toBe(1);
    expect(ifMatch).toEqual(['"2"']);
    expect(store.trips[0]!.bank![0]).toMatchObject({ name: 'Nanzen-ji temple', notes: 'Aqueduct', version: 3 });
  });

  test('a place goes back to the ideas: one POST .../to-bank with If-Match and an Idempotency-Key once the undo window closes', async ({ page }) => {
    const headers: Array<Record<string, string>> = [];
    page.on('request', (r) => { if (/\/to-bank$/.test(new URL(r.url()).pathname)) headers.push(r.headers()); });
    const trip = kyotoTrip();
    trip.destinations[0]!.days = [{ ...dayRow({ id: 21, destination_id: 11, date: '2026-03-01' }), activities: [activityRow({ id: 31, day_id: 21, name: 'Kinkaku-ji', version: 4 })] }] as never;
    const store = await open(page, trip, '#city/11/2026-03-01');
    const back = page.locator('[data-role="to-bank"]');
    if (!(await back.isVisible())) await page.locator('[data-role="more"]').first().click(); // a narrow row keeps it in "More"
    await expect(back).toHaveAccessibleName('Move Kinkaku-ji back to ideas');
    await back.click();
    await expect(page.locator('#te-snackbar')).toContainText('is back in ideas');
    await expect.poll(() => headers.length, { timeout: 15_000 }).toBe(1);
    expect(headers[0]!['if-match']).toBe('"4"');
    expect(headers[0]!['idempotency-key']).toBeTruthy();
    expect(store.trips[0]!.destinations[0]!.days[0]!.activities).toHaveLength(0);
    expect(store.trips[0]!.bank!.map((b) => [b.name, b.destination_id])).toEqual([['Kinkaku-ji', 11]]);
  });

  test('an idea dragged with the mouse onto a day tab goes to that day; "Move to a day..." stays the way without a drag', async ({ page }) => {
    const store = await open(page, withIdeas([idea(61, 'Nanzen-ji'), idea(62, 'Ginkaku-ji')]));
    await expect(page.locator('#place-bank-drag-hint')).toBeVisible();
    const grip = page.locator('#place-bank-list [data-role="bank-grip"]').first();
    await expect(grip).toHaveAccessibleName('Drag Nanzen-ji to a day');
    const from = (await grip.boundingBox())!;
    const to = (await page.locator('#day-chips [data-date="2026-03-03"]').boundingBox())!;
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + 30, from.y - 10, { steps: 4 });
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
    await expect(page.locator('.te-drag-ghost')).toHaveText('Nanzen-ji');
    await expect(page.locator('#day-chips [data-date="2026-03-03"]')).toHaveClass(/is-drop-target/);
    await page.mouse.up();
    await expect(page.locator('#place-bank-list .te-bank-name')).toHaveText(['Ginkaku-ji']);
    await expect(page.locator('#day-chips [data-date="2026-03-03"] .te-day-count')).toHaveText('1');
    await expect.poll(() => store.writes('POST').filter((c) => /\/bank\/61\/schedule$/.test(c.path)).length).toBe(1);
  });

  test('with two cities each shows its own ideas and those of the whole trip', async ({ page }) => {
    const trip = kyotoTrip();
    trip.end_date = '2026-03-07';
    trip.destinations.push({ ...destinationRow({ id: 12, trip_id: 1, city_name: 'Osaka', country: 'Japan', start_date: '2026-03-06', end_date: '2026-03-07', lat: 34.69, lng: 135.5, order_index: 1 }), hotel: null, days: [] } as never);
    await open(page, withIdeas([idea(61, 'Nanzen-ji', { destination_id: 11 }), idea(62, 'Dotonbori', { destination_id: 12 }), idea(63, 'Anywhere')], trip));
    await expect(page.locator('#place-bank-list .te-bank-name')).toHaveText(['Nanzen-ji', 'Anywhere']);
    await page.goto('trip-edit.html?tripId=1#city/12');
    await expect(page.locator('#place-bank-list .te-bank-name')).toHaveText(['Dotonbori', 'Anywhere']);
  });
});
