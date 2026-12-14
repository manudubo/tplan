import { test, expect, type Page } from '@playwright/test';
import { emptyTrip } from './fixtures/mockTripStore';
import { openEditor, saved } from './fixtures/editorHelpers';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { japanTrip, routeOwnerTrip } from './fixtures/mockTripView';

/**
 * Owner feedback on the editor's searches and links (hermetic: mocked Keycloak, API, Nominatim, Wikidata):
 *  - the trip's countries are CHOSEN in the Trip tab and saved;
 *  - the destination search is restricted to them (chosen, else the stops' countries; nothing known = unrestricted);
 *  - "add a place" never reaches further than 400 km from the stop's city, and says so;
 *  - suggestions: three cards, replaced when added, never a planned place, hidden when the request fails;
 *  - "View on Maps" opens the place by name, not raw coordinates.
 */

test.use({ storageState: { cookies: [], origins: [] } });

const madridTrip = (over: Record<string, unknown> = {}, planned: Array<{ name: string; lat: string | null; lng: string | null }> = []) => emptyTrip({
  name: 'Spain', start_date: '2026-03-02', end_date: '2026-03-08',
  destinations: [{
    id: 1, trip_id: 1, city_name: 'Madrid', country: 'España', start_date: '2026-03-02', end_date: '2026-03-05',
    lat: '40.4168', lng: '-3.7038', zoom_level: 12, order_index: 0, hotel: null,
    days: planned.length
      ? [{ id: 1, destination_id: 1, date: '2026-03-02', label: null, color_hex: '#FF3B30', order_index: 0,
        activities: planned.map((p, i) => ({ id: 10 + i, day_id: 1, name: p.name, lat: p.lat, lng: p.lng, notes: null, is_optional: false, is_generic: false, maps_url: null, order_index: i, time: null })) }]
      : [],
  }],
  ...over,
});

const geocodeCalls = (store: Awaited<ReturnType<typeof openEditor>>) => store.calls.filter((c) => c.path === '/geocode');

test.describe('choosing the trip countries', () => {
  test('pick with the keyboard, see a chip with a remove button, it is saved and survives a reload', async ({ page }) => {
    const store = await openEditor(page, emptyTrip({ name: 'Iberia' }), {}, '#trip');
    const box = page.getByRole('combobox', { name: 'Countries of this trip' });
    await box.fill('portu');
    await expect(page.getByRole('option', { name: /Portugal/ })).toBeVisible();
    await box.press('ArrowDown');
    await box.press('Enter');
    await expect(page.locator('.te-chip-text')).toHaveText(['Portugal (PT)']);
    await box.fill('españa'); // the Spanish name works too
    await page.getByRole('option', { name: /Spain/ }).click();
    await expect(page.locator('.te-chip-text')).toHaveText(['Portugal (PT)', 'Spain (ES)']);
    await saved(page);
    expect(store.writes('PATCH').at(-1)?.body).toEqual({ countries: ['PT', 'ES'] });
    expect(store.trips[0]!['countries']).toEqual(['PT', 'ES']);
    await page.reload();
    await expect(page.locator('.te-chip-text')).toHaveText(['Portugal (PT)', 'Spain (ES)']);
  });

  test('a chip is removed with its button, and the choice is saved', async ({ page }) => {
    const store = await openEditor(page, emptyTrip({ name: 'Iberia', countries: ['PT', 'ES'] }), {}, '#trip');
    await page.getByRole('button', { name: 'Remove Portugal' }).click();
    await expect(page.locator('.te-chip-text')).toHaveText(['Spain (ES)']);
    await expect(page.getByRole('combobox', { name: 'Countries of this trip' })).toBeFocused();
    await saved(page);
    expect(store.writes('PATCH').at(-1)?.body).toEqual({ countries: ['ES'] });
  });

  test('an old trip with no chosen country says which countries its stops give; the text carries no flag or emoji', async ({ page }) => {
    await openEditor(page, madridTrip(), {}, '#trip');
    await expect(page.locator('#derived-countries')).toContainText('No country chosen');
    await expect(page.locator('#derived-countries .te-country-pill')).toHaveText(['Spain']); // the app language, not the stored Spanish name (UX-09)
    const text = await page.locator('.te-country-picker').innerText();
    expect(text).not.toMatch(/\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]/u);
  });

  test('chips and the list have square corners', async ({ page }) => {
    await openEditor(page, emptyTrip({ name: 'Iberia', countries: ['PT', 'ES'] }), {}, '#trip');
    await page.getByRole('combobox', { name: 'Countries of this trip' }).fill('jap');
    await expect(page.getByRole('option').first()).toBeVisible();
    const radii = await page.locator('.te-country-picker *').evaluateAll((els) => els
      .map((e) => getComputedStyle(e).borderRadius).filter((r) => r !== '0px' && r !== ''));
    expect(radii).toEqual([]);
  });

  test('a new trip is created with the countries picked on the first screen', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await stubMapThirdParty(page);
    const { mockTripStore } = await import('./fixtures/mockTripStore');
    const store = await mockTripStore(page, {});
    await page.goto('trip-edit.html?new=1');
    await page.locator('#trip-name').fill('Japan');
    const box = page.getByRole('combobox', { name: 'Countries of this trip' });
    await box.fill('japan');
    await box.press('Enter');
    await page.locator('#metadata-save-btn').click();
    await expect(page).toHaveURL(/tripId=\d+/);
    expect(store.writes('POST').find((c) => c.path === '/trips')?.body).toMatchObject({ name: 'Japan', countries: ['JP'] });
  });
});

test.describe('destination search is restricted to the trip countries', () => {
  const search = async (page: Page, q: string) => {
    await page.locator('#dest-search').fill(q);
    await page.locator('#dest-search').press('Enter');
  };

  test('chosen countries: the request carries countrycodes and a homonym elsewhere never comes back', async ({ page }) => {
    const store = await openEditor(page, emptyTrip({ name: 'Spain', countries: ['ES'] }), {}, '#route');
    await expect(page.locator('#dest-scope-hint')).toContainText('Searching in Spain');
    await search(page, 'Retiro');
    const options = page.locator('#dest-search-list .place-option:not(.place-option--free)');
    await expect(options).toHaveCount(2);
    await expect(page.locator('#dest-search-list')).not.toContainText('Lima');
    await expect(page.locator('#dest-search-list')).not.toContainText('Buenos Aires');
    expect(geocodeCalls(store).at(-1)?.query?.['countrycodes']).toBe('es');
  });

  test('a country with no match says where it looked, and offers to add the text without a location', async ({ page }) => {
    await openEditor(page, emptyTrip({ name: 'Spain', countries: ['ES'] }), {}, '#route');
    await search(page, 'Kyoto');
    await expect(page.locator('#dest-search-list .place-option:not(.place-option--free)')).toHaveCount(0);
    await expect(page.locator('.te-route .place-notice')).toHaveText('Only searching in Spain');
    await expect(page.locator('#dest-search-list .place-option--free')).toBeVisible();
  });

  test('no chosen country: the countries of the stops apply (Spanish country names resolve)', async ({ page }) => {
    const store = await openEditor(page, madridTrip(), {}, '#route');
    await expect(page.locator('#dest-scope-hint')).toContainText('Searching in Spain, the country of your stops');
    await search(page, 'Retiro');
    await expect(page.locator('#dest-search-list .place-option:not(.place-option--free)')).toHaveCount(2);
    expect(geocodeCalls(store).at(-1)?.query?.['countrycodes']).toBe('es');
  });

  test('no country information at all: no restriction, no hint', async ({ page }) => {
    const store = await openEditor(page, emptyTrip({ name: 'Anywhere' }), {}, '#route');
    await expect(page.locator('#dest-scope-hint')).toBeHidden();
    await search(page, 'Retiro');
    await expect(page.locator('#dest-search-list .place-option:not(.place-option--free)')).toHaveCount(4);
    expect(geocodeCalls(store).at(-1)?.query?.['countrycodes']).toBeUndefined();
  });

  test('choosing another country in the Trip tab changes the next search', async ({ page }) => {
    const store = await openEditor(page, emptyTrip({ name: 'Peru', countries: ['ES'] }), {}, '#trip');
    const box = page.getByRole('combobox', { name: 'Countries of this trip' });
    await page.getByRole('button', { name: 'Remove Spain' }).click();
    await box.fill('peru');
    await box.press('Enter');
    await page.goto('trip-edit.html?tripId=1#route');
    await search(page, 'Retiro');
    await expect(page.locator('#dest-search-list')).toContainText('Lima');
    expect(geocodeCalls(store).at(-1)?.query?.['countrycodes']).toBe('pe');
  });
});

test.describe('"add a place" stays within 400 km of the stop', () => {
  const openCity = async (page: Page, trip: unknown) => {
    const store = await openEditor(page, trip, {}, '#city/1/2026-03-02');
    await expect(page.locator('#act-search')).toBeVisible();
    return store;
  };
  const searchPlace = async (page: Page, q: string) => {
    await page.locator('#act-search').fill(q);
    await page.locator('#act-search').press('Enter');
  };

  test('exactly which rows survive: the park in Madrid, not Lima, Buenos Aires or Barcelona', async ({ page }) => {
    const store = await openCity(page, madridTrip());
    await searchPlace(page, 'Retiro');
    const options = page.locator('#act-search-list .place-option:not(.place-option--free)');
    await expect(options).toHaveCount(1);
    await expect(options.first()).toContainText('Parque del Retiro');
    await expect(page.locator('.place-notice').filter({ hasText: 'Only places within 400 km of Madrid are shown' })).toBeVisible();
    const q = geocodeCalls(store).at(-1)!.query!;
    expect(q['bounded']).toBe('1');
    expect(q['countrycodes']).toBeUndefined();
    const [minLng, minLat, maxLng, maxLat] = q['viewbox']!.split(',').map(Number) as [number, number, number, number];
    expect(minLat).toBeLessThan(40.4168 - 3);
    expect(maxLat).toBeGreaterThan(40.4168 + 3);
    expect(minLng).toBeLessThan(-3.7038);
    expect(maxLng).toBeGreaterThan(-3.7038);
  });

  test('a day trip inside the limit shows its distance (beyond 30 km) and no hint', async ({ page }) => {
    await openCity(page, madridTrip());
    await searchPlace(page, 'Toledo');
    await expect(page.locator('#act-search-list .place-option').first()).toContainText(/Toledo.*\d+ km from Madrid/);
    await expect(page.locator('.place-notice').filter({ hasText: '400 km' })).toBeHidden();
  });

  test('a place right in the city has no distance label', async ({ page }) => {
    await openCity(page, madridTrip());
    await searchPlace(page, 'Madrid');
    await expect(page.locator('#act-search-list .place-option').first()).toBeVisible();
    await expect(page.locator('#act-search-list')).not.toContainText('km from');
  });

  test('zero results: the usual empty message, free text still offered', async ({ page }) => {
    await openCity(page, madridTrip());
    await searchPlace(page, 'zzzz nothing');
    await expect(page.locator('.place-status').filter({ hasText: 'No places found' }).first()).toBeVisible();
    await expect(page.locator('#act-search-list .place-option--free')).toBeVisible();
  });

  test('a stop without coordinates falls back to the trip countries (no distance rule, no viewbox)', async ({ page }) => {
    const trip = madridTrip({ countries: ['ES'] });
    (trip as unknown as { destinations: Array<Record<string, unknown>> }).destinations[0]!['lat'] = null;
    (trip as unknown as { destinations: Array<Record<string, unknown>> }).destinations[0]!['lng'] = null;
    const store = await openCity(page, trip);
    await searchPlace(page, 'Retiro');
    await expect(page.locator('#act-search-list .place-option:not(.place-option--free)')).toHaveCount(2); // both Spanish rows, Lima/BA excluded
    const q = geocodeCalls(store).at(-1)!.query!;
    expect(q['countrycodes']).toBe('es');
    expect(q['viewbox']).toBeUndefined();
    expect(q['bounded']).toBeUndefined();
  });

  test('the free-text fallback and a pasted link still work', async ({ page }) => {
    const store = await openCity(page, madridTrip());
    await searchPlace(page, 'Churros San Gines');
    await page.locator('#act-search-list .place-option--free').click();
    await expect(page.locator('#activity-list .te-act').first()).toBeVisible();
    await saved(page);
    expect(store.writes('POST').find((c) => c.path.endsWith('/activities'))?.body).toMatchObject({ name: 'Churros San Gines' });
  });
});

test.describe('suggestions', () => {
  const names = ['Palacio Real', 'Museo del Prado', 'Plaza Mayor', 'Templo de Debod', 'Gran Via', 'Mercado de San Miguel', 'Puerta del Sol'];
  const wikidata = names.map((name, i) => ({ name, description: `${name} description`, lat: 40.40 + i * 0.01, lng: -3.70, imageUrl: null, wikiUrl: null }));
  const cards = (page: Page) => page.locator('.te-suggestion-name');
  const open = async (page: Page, trip: unknown, suggestions: unknown[] | 'down' = wikidata) => {
    const store = await openEditor(page, trip, { suggestions }, '#city/1/2026-03-02');
    return store;
  };

  test('always three cards; adding one replaces it with the next candidate and does not refetch', async ({ page }) => {
    const store = await open(page, madridTrip());
    await expect(cards(page)).toHaveText(['Palacio Real', 'Museo del Prado', 'Plaza Mayor']);
    await page.locator('.te-suggestion-add').first().click();
    await expect(cards(page)).toHaveText(['Museo del Prado', 'Plaza Mayor', 'Templo de Debod']);
    await page.locator('.te-suggestion-add').nth(1).click();
    await expect(cards(page)).toHaveText(['Museo del Prado', 'Templo de Debod', 'Gran Via']);
    await saved(page);
    expect(store.calls.filter((c) => c.path === '/suggestions')).toHaveLength(1);
    expect(store.writes('POST').filter((c) => c.path.endsWith('/activities')).map((c) => (c.body as { name: string }).name)).toEqual(['Palacio Real', 'Plaza Mayor']);
  });

  test('a suggestion that is added opens the place by name on Google Maps', async ({ page }) => {
    const store = await open(page, madridTrip());
    await page.locator('.te-suggestion-add').first().click();
    await saved(page);
    const body = store.writes('POST').find((c) => c.path.endsWith('/activities'))!.body as { maps_url: string };
    expect(body.maps_url).toBe('https://www.google.com/maps/search/?api=1&query=Palacio%20Real%2C%20Madrid');
  });

  test('never suggests a place already planned on any day of the stop', async ({ page }) => {
    await open(page, madridTrip({}, [
      { name: 'museo del prado', lat: null, lng: null },
      { name: 'Somewhere', lat: '40.4', lng: '-3.7' }, // a different name at Palacio Real's point (the first candidate)
    ]));
    await expect(cards(page)).toHaveText(['Plaza Mayor', 'Templo de Debod', 'Gran Via']);
  });

  test('a failed fetch hides the panel', async ({ page }) => {
    await open(page, madridTrip(), 'down');
    await expect(page.locator('#day-panel')).toBeVisible();
    await expect(page.locator('.te-suggestions')).toBeHidden();
  });

  test('an empty answer hides the panel too', async ({ page }) => {
    await open(page, madridTrip(), []);
    await expect(page.locator('#day-panel')).toBeVisible();
    await expect(page.locator('.te-suggestions')).toBeHidden();
  });
});

test.describe('"View on Maps" opens the place', () => {
  test('the legend button of a saved place searches "name, city", never raw coordinates', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await mockApi(page);
    await stubMapThirdParty(page);
    await routeOwnerTrip(page, japanTrip(), {});
    await page.goto('trip.html?tripId=11&destIndex=0');
    const item = page.locator('#legend-grid .legend-item', { hasText: 'Senso-ji' });
    const button = item.locator('a.legend-action-btn:not(.directions)');
    await expect(button).toHaveAttribute('href', 'https://www.google.com/maps/search/?api=1&query=Senso-ji%2C%20Tokyo');
    await expect(button).toHaveAttribute('title', 'View Senso-ji on Google Maps');
    await expect(button).not.toHaveAttribute('href', /query=-?\d+\.\d+/);
  });

  test('the trip page shows the trip countries under the dates (the stops\' own when none were chosen)', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await mockApi(page);
    await stubMapThirdParty(page);
    await routeOwnerTrip(page, japanTrip(), {});
    await page.goto('trip.html?tripId=11');
    await expect(page.locator('#trip-countries')).toHaveText('Country: Japan');
    const chosen = { ...japanTrip(), countries: ['JP', 'KR'] };
    await routeOwnerTrip(page, chosen, {});
    await page.goto('trip.html?tripId=11');
    await expect(page.locator('#trip-countries')).toHaveText('Countries: Japan, South Korea');
  });
});
