import { test, expect, type Locator, type Page } from '@playwright/test';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { mockTripStore, emptyTrip, type TripStore } from './fixtures/mockTripStore';
import { destinationRow } from './fixtures/apiRows';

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
    await expect.poll(() => store.writes('POST').filter((c) => /\/bank\/\d+\/schedule$/.test(c.path)).length).toBe(15);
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
    for (const sel of ['[data-role="bank-move"]', '[data-role="bank-remove"]', '#place-bank-spread']) await expect(page.locator(sel)).toBeHidden();
  });
});
