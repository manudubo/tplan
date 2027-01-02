import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';

/**
 * UX-01 (docs/audits/2026-10-15-ux-performance.md): the create-trip dialog declares
 * role=dialog aria-modal but left focus on the opener behind the overlay and ignored Escape.
 * Keyboard-only: it must behave like the delete-trip dialog (focus in, Tab cycles, Escape closes
 * unless a request is running, focus back on the opener, page behind inert).
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test trip-create-dialog-a11y --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

async function openFromKeyboard(page: Page, trips: 'none' | 'some' = 'none') {
  await mockKeycloakLoggedIn(page);
  const calls = await mockApi(page, trips === 'none' ? { trips: [] } : {});
  await stubMapThirdParty(page);
  await page.goto('dashboard.html');
  // An empty list has one create action, the one in the empty state; a list with trips keeps the header button.
  const opener = trips === 'none' ? page.locator('#empty-state-create-btn') : page.locator('#new-trip-btn');
  await expect(opener).toBeVisible();
  await opener.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#create-trip-overlay')).toBeVisible();
  return { calls, opener };
}

test.describe('create-trip dialog: keyboard and focus', () => {
  test('opening moves focus to the first field; the page behind is inert', async ({ page }) => {
    await openFromKeyboard(page);
    await expect(page.locator('#trip-dest')).toBeFocused(); // REF-03: the destination is the first field
    // showModal() makes the rest of the page inert (no attribute is set): the dialog matches :modal.
    expect(await page.evaluate(() => document.querySelector('#create-trip-overlay')!.matches(':modal'))).toBe(true);
    // The Sheet is a native <dialog> opened with showModal(): modal by construction; its panel says so for assistive tech.
    await expect(page.locator('#create-trip-overlay [role="dialog"]')).toHaveAttribute('aria-modal', 'true');
    await expect(page.getByRole('dialog', { name: /create new trip|crear nuevo viaje/i })).toBeVisible();
  });

  test('Tab and Shift+Tab cycle inside the dialog and never reach the page behind', async ({ page }) => {
    await openFromKeyboard(page);
    const inside = () => page.evaluate(() => !!document.activeElement?.closest('#create-trip-overlay'));
    const submit = page.locator('#create-trip-form [type="submit"]');
    // Date inputs have several internal Tab stops (month/day/year): walk with a bound instead of counting.
    const seen = new Set<string>();
    for (let i = 0; i < 20 && !(await submit.evaluate((el) => el === document.activeElement)); i++) {
      await page.keyboard.press('Tab');
      expect(await inside()).toBe(true);
      seen.add(await page.evaluate(() => document.activeElement?.id ?? ''));
    }
    // N-03 (ad490fe0): while empty, the description is folded and its Tab stop is the "Add a description" link.
    expect([...seen]).toEqual(expect.arrayContaining(['trip-description-add', 'plan-with-ai-btn', 'create-trip-cancel']));
    await expect(submit).toBeFocused();
    // The first control in the dialog is the Sheet's close button (above the "Plan with AI" entry and the form).
    const first = page.locator('#create-trip-overlay .jp-sheet__close');
    await page.keyboard.press('Tab'); // wraps forwards
    await expect(first).toBeFocused();
    await page.keyboard.press('Shift+Tab'); // wraps backwards
    await expect(submit).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(page.locator('#create-trip-cancel')).toBeFocused();
  });

  test('Escape closes it and returns focus to the New Trip button', async ({ page }) => {
    const { opener } = await openFromKeyboard(page);
    await page.keyboard.press('Escape');
    await expect(page.locator('#create-trip-overlay')).toBeHidden();
    await expect(opener).toBeFocused();
    expect(await page.evaluate(() => document.querySelector(':modal'))).toBeNull();
    // And it can be reopened with the keyboard.
    await page.keyboard.press('Enter');
    await expect(page.locator('#create-trip-overlay')).toBeVisible();
    await expect(page.locator('#trip-dest')).toBeFocused(); // REF-03: the destination is the first field
  });

  test('Cancel returns focus to the opener too', async ({ page }) => {
    const { opener } = await openFromKeyboard(page);
    await page.locator('#create-trip-cancel').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#create-trip-overlay')).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test('the empty-state button opens it and Escape returns focus to that button', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await mockApi(page, { trips: [] });
    await stubMapThirdParty(page);
    await page.goto('dashboard.html');
    const emptyBtn = page.locator('#trips-grid button', { hasText: /create|new|first/i }).first();
    await expect(emptyBtn).toBeVisible();
    await emptyBtn.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#trip-dest')).toBeFocused(); // REF-03: the destination is the first field
    await page.keyboard.press('Escape');
    await expect(page.locator('#create-trip-overlay')).toBeHidden();
    await expect(emptyBtn).toBeFocused();
  });

  test('submitting hands over to the editor at once (optimistic create): no dialog is left busy behind', async ({ page }) => {
    await mockKeycloakLoggedIn(page);
    await mockApi(page, { trips: [] });
    await stubMapThirdParty(page);
    await page.goto('dashboard.html');
    await expect(page.locator('#empty-state-create-btn')).toBeVisible(); // empty list: the one create action
    await page.locator('#empty-state-create-btn').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#trip-dest')).toBeFocused(); // REF-03: the destination is the first field
    await page.locator('#trip-name').fill('Japan 2027');
    await page.keyboard.press('Enter');
    if (process.env.HANDOFF_BUILD === '1') {
      // With the in-document handoff (on in production, VITE_FEATURE_INDOC_HANDOFF) the trip is created first and the editor
      // opens in this same document (pages/dashboard.ts handleCreateTrip): its address, and no dialog left behind.
      await expect(page).toHaveURL(/trip-edit\.html\?tripId=\d+/);
      await expect(page.locator('#te-workspace')).toBeVisible();
      await expect(page.locator('#create-trip-overlay[aria-busy="true"], #create-trip-overlay:visible')).toHaveCount(0);
      return;
    }
    // The create no longer waits on this page: the editor opens with what was typed and finishes the POST there.
    await expect(page).toHaveURL(/trip-edit\.html\?pending=1/);
  });
});
