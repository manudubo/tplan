import { expect, type Page } from '@playwright/test';
import { mockTripStore, emptyTrip, type TripStore, type StoreOptions } from './mockTripStore';
import { mockKeycloakLoggedIn } from './mockKeycloak';
import { stubMapThirdParty } from './mockThirdParty';

export async function openEditor(
  page: Page,
  trip: unknown = emptyTrip(),
  options: StoreOptions = {},
  hash = '',
): Promise<TripStore> {
  await mockKeycloakLoggedIn(page);
  await stubMapThirdParty(page);
  const store = await mockTripStore(page, { trips: trip ? [trip] : [], ...options });
  await page.goto(`trip-edit.html?tripId=1${hash}`);
  await expect(page.locator('#te-workspace')).toBeVisible();
  // The skeleton paints before the trip arrives; "open" means the real editor is mounted (its code and data are loaded).
  await expect(page.locator('#te-shell')).toHaveCount(0);
  return store;
}

export async function openNew(page: Page, options: StoreOptions = {}): Promise<TripStore> {
  await mockKeycloakLoggedIn(page);
  await stubMapThirdParty(page);
  const store = await mockTripStore(page, options);
  await page.goto('trip-edit.html?new=1');
  await expect(page.locator('#metadata-form')).toBeVisible();
  return store;
}

export async function addCity(page: Page, query: string, pick = 0, dates?: { start: string; end?: string }): Promise<void> {
  await page.locator('#dest-search').fill(query);
  const opt = page.locator('#dest-search-list .place-option:not(.place-option--free)').nth(pick);
  await expect(opt).toBeVisible();
  await opt.click();
  await confirmDestDates(page, dates?.start, dates?.end);
}

/**
 * Confirms the inline date sub-form ("Add to route"), filling a start date when none was suggested.
 * When the trip's own dates fit, the city is added at once (no form): explicit dates are then applied through "Change dates".
 */
export async function confirmDestDates(page: Page, start?: string, end?: string): Promise<void> {
  const startInput = page.locator('#dest-add-start');
  const added = page.locator('.te-dest');
  // The form shows at once when the dates need choosing; when the trip's own dates fit the city is added synchronously and the form never shows.
  const formShown = await startInput.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false);
  if (!formShown) {
    await expect(added.first()).toBeVisible();
    if (start === undefined && end === undefined) return;
    await added.last().locator('[data-role="more"]').click();
    await added.last().locator('[data-role="change-dates"]').click();
    await expect(startInput).toBeVisible();
    if (start !== undefined) await startInput.fill(start);
    if (end !== undefined) await page.locator('#dest-add-end').fill(end);
    const save = page.getByRole('button', { name: 'Save dates' });
    await expect(save).toBeEnabled();
    await save.click();
    await expect(startInput).toBeHidden();
    return;
  }
  if (start !== undefined) await startInput.fill(start);
  else if (!(await startInput.inputValue())) {
    await startInput.fill((await startInput.getAttribute('min')) || '2026-05-01');
  }
  if (end !== undefined) await page.locator('#dest-add-end').fill(end);
  const add = page.getByRole('button', { name: 'Add to route' });
  await expect(add).toBeEnabled();
  await add.click();
  await expect(startInput).toBeHidden();
}

/**
 * With the place bank built in (VITE_FEATURE_PLACE_BANK, on in production), a trip without any place opens its city on the
 * trip's ideas, and what the add box adds goes there (docs/design/PLACE-BANK.md, views/cityView.ts). A person who wants the
 * place on the selected day presses Ideas again to leave them; this does the same. A build without the bank has no button.
 */
export async function onTheDay(page: Page): Promise<void> {
  const ideas = page.locator('#place-bank-toggle[aria-pressed="true"]');
  if (await ideas.count()) {
    await ideas.click();
    await expect(page.locator('#place-bank-toggle')).toHaveAttribute('aria-pressed', 'false');
  }
}

/** Add a place found by the search to the selected day (leaving the ideas first, where the bank shows them). */
export async function addPlace(page: Page, query: string): Promise<void> {
  await onTheDay(page);
  await page.locator('#act-search').fill(query);
  const opt = page.locator('#act-search-list .place-option:not(.place-option--free)').first();
  await expect(opt).toBeVisible();
  await opt.click();
}

export const saved = (page: Page) => expect(page.locator('#save-status')).toHaveAttribute('data-state', 'saved');


/**
 * Go to a part of the editor the way a person does since the numbered steps were removed (docs/design/ux-redesign-v2/09-editor-ia.md):
 * Share and Budget are the two buttons of the header, the trip details are the card at the top of the Route, and the Route is
 * reached by the "Back to route" / "All destinations" button of the tool or city that is open.
 */
/** Open City details (the dates, name, zoom and pin of the city) under the city band; it starts closed. */
export async function openCityDetails(page: Page): Promise<void> {
  const toggle = page.locator('#city-details-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(page.locator('#city-details')).toBeVisible();
}

/** Open Day options (the day's title and colour) under the day row; it starts closed. */
export async function openDayOptions(page: Page): Promise<void> {
  const toggle = page.locator('#day-options-toggle');
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(page.locator('#day-options')).toBeVisible();
}

export async function goStep(page: Page, step: 'route' | 'trip' | 'share' | 'budget'): Promise<void> {
  if (step === 'share' || step === 'budget') {
    await page.locator(`#te-tool-${step}`).click();
    return;
  }
  // The hash says where the person is: in a tool (Share, Budget) or a city the way back is that view's own button, which
  // is clicked with the usual wait (a tool loads lazily after its button is tapped, so it may not be drawn yet).
  const hash = await page.evaluate(() => location.hash);
  if (hash.startsWith('#share') || hash.startsWith('#budget')) await page.locator('#te-back-route').click();
  else if (hash.startsWith('#city')) await page.locator('#city-back').click();
  if (step === 'trip') {
    const toggle = page.locator('#trip-details-toggle');
    await expect(toggle).toBeVisible();
    if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
    await expect(page.locator('#metadata-form')).toBeVisible();
  } else {
    await expect(page.locator('#dest-search')).toBeVisible();
  }
}
