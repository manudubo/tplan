import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';
import { mockOpenMeteo } from './fixtures/mockOpenMeteo';
import { japanTrip, routeOwnerTrip, routeTripList } from './fixtures/mockTripView';

/**
 * The command palette (docs/design/ux-redesign-v4/V5-B-command-palette.md): Ctrl/Cmd+K on the account pages opens a modal
 * combobox of navigation and light commands; the landing and the demo pages keep "Ctrl+K focuses the search field".
 * Hermetic: Keycloak, API and tiles are mocked.
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test command-palette --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

const TRIP = japanTrip();

async function signedIn(page: Page): Promise<void> {
  await mockKeycloakLoggedIn(page);
  await stubMapThirdParty(page);
  await stubWidgetApis(page);
  await mockOpenMeteo(page);
  await mockApi(page, { trips: [TRIP] });
  await routeTripList(page, [TRIP]);
  await routeOwnerTrip(page, TRIP);
}

async function dashboard(page: Page): Promise<void> {
  await signedIn(page);
  await page.goto('dashboard.html');
  await expect(page.locator('#new-trip-btn')).toBeVisible();
}

const dialog = (page: Page) => page.getByRole('dialog', { name: 'Command palette' });
const field = (page: Page) => dialog(page).getByRole('combobox');
const rows = (page: Page) => page.locator('.jp-palette').getByRole('option');

test.describe('command palette on the account pages', () => {
  test('Ctrl+K opens a named modal dialog with the combobox and listbox pattern, focus in the field', async ({ page }) => {
    await dashboard(page);
    await page.keyboard.press('Control+k');

    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page)).toHaveAttribute('aria-modal', 'true');
    await expect(field(page)).toBeFocused();
    await expect(field(page)).toHaveAttribute('aria-expanded', 'true');
    await expect(field(page)).toHaveAttribute('aria-autocomplete', 'list');
    const listId = await field(page).getAttribute('aria-controls');
    await expect(page.locator(`#${listId}`)).toHaveAttribute('role', 'listbox');
    await expect(rows(page).first()).toHaveAttribute('aria-selected', 'true');
    const active = await field(page).getAttribute('aria-activedescendant');
    expect(active).toBe(await rows(page).first().getAttribute('id'));
    await expect(page.locator('[role="status"]', { hasText: 'commands available' })).toHaveCount(1);
    // The search bar did not take the shortcut.
    await expect(page.locator('search-bar input.search-input')).not.toBeFocused();
  });

  test('typing filters the list and keeps the best match highlighted', async ({ page }) => {
    await dashboard(page);
    await page.keyboard.press('Control+k');
    await field(page).fill('dark');
    await expect(rows(page)).toHaveText(['Theme: Dark']);
    await expect(rows(page).first()).toHaveAttribute('aria-selected', 'true');
    await field(page).fill('zzqx');
    await expect(rows(page)).toHaveText(['Search places and notes for "zzqx"']);
  });

  test('arrow keys move the highlight and Enter runs it: Profile and account opens the profile page', async ({ page }) => {
    await dashboard(page);
    await page.keyboard.press('Control+k');
    await expect(rows(page).nth(0)).toHaveText('Go to My trips');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(rows(page).nth(2)).toHaveAttribute('aria-selected', 'true');
    await expect(field(page)).toHaveAttribute('aria-activedescendant', (await rows(page).nth(2).getAttribute('id')) ?? '');
    await page.keyboard.press('ArrowUp');
    await expect(rows(page).nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/profile\.html/);
  });

  test('New trip opens the existing create flow', async ({ page }) => {
    await dashboard(page);
    await page.keyboard.press('Control+k');
    await field(page).fill('new trip');
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator('#create-trip-overlay #trip-name')).toBeFocused();
  });

  test('from another page, New trip lands on the dashboard with the form open, once', async ({ page }) => {
    await signedIn(page);
    await page.goto('profile.html');
    await expect(page.locator('#profile-email')).toHaveText('test@example.com');
    await page.keyboard.press('Control+k');
    await field(page).fill('new trip');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/dashboard\.html/);
    await expect(page.locator('#create-trip-overlay #trip-name')).toBeVisible();
    expect(page.url()).not.toContain('new=1');
  });

  test('the theme command switches the theme and says which one is current', async ({ page }) => {
    await dashboard(page);
    await page.keyboard.press('Control+k');
    await field(page).fill('theme');
    await expect(rows(page).filter({ hasText: 'System' })).toContainText('Current');
    await field(page).fill('dark');
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await page.keyboard.press('Control+k');
    await field(page).fill('dark');
    await expect(rows(page).first()).toContainText('Current');
  });

  test('a query that matches no command is handed to the global search', async ({ page }) => {
    await dashboard(page);
    await page.keyboard.press('Control+k');
    await field(page).fill('ramen');
    await expect(rows(page)).toHaveText(['Search places and notes for "ramen"']);
    await page.keyboard.press('Enter');
    await expect(dialog(page)).toHaveCount(0);
    await expect(page.locator('search-bar input.search-input')).toHaveValue('ramen');
    await expect(page.locator('search-bar input.search-input')).toBeFocused();
  });

  test('Escape closes it and focus goes back to the control that was focused', async ({ page }) => {
    await dashboard(page);
    const opener = page.locator('#new-trip-btn');
    await expect(opener).toBeVisible();
    await opener.focus();
    await page.keyboard.press('Control+k');
    await expect(field(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  test('Ctrl+K again closes it, and Tab stays inside the dialog', async ({ page }) => {
    await dashboard(page);
    await page.keyboard.press('Control+k');
    await expect(field(page)).toBeFocused();
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Tab');
      expect(await dialog(page).evaluate((d) => d.contains(document.activeElement))).toBe(true);
    }
    await field(page).focus();
    await page.keyboard.press('Control+k');
    await expect(dialog(page)).toHaveCount(0);
  });

  test('the top bar has a labelled Commands button that opens it and gets the focus back', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await dashboard(page);
    const button = page.locator('travel-nav .palette-trigger');
    await expect(button).toBeVisible();
    await expect(button).toHaveText('Commands');
    await expect(button).toHaveAccessibleName('Commands');
    await button.click();
    await expect(dialog(page)).toBeVisible();
    await expect(field(page)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(button).toBeFocused();
  });

  test('speaks Spanish with the Spanish catalog', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('travelmap.locale', 'es'));
    await dashboard(page);
    await page.keyboard.press('Control+k');
    const es = page.getByRole('dialog', { name: 'Paleta de comandos' });
    await expect(es).toBeVisible();
    await expect(rows(page).first()).toHaveText('Ir a Mis viajes');
    await es.getByRole('combobox').fill('oscuro');
    await expect(rows(page)).toHaveText(['Tema: Oscuro']);
  });
});

test.describe('command palette on a trip page', () => {
  test('lists the open trip\'s stops and jumps to one', async ({ page }) => {
    await signedIn(page);
    await page.goto('trip.html?tripId=11');
    await expect(page.locator('#overview-cities .city-card')).toHaveCount(5);
    await page.keyboard.press('Control+k');
    await field(page).fill('kyoto');
    await expect(rows(page)).toHaveText(['Go to Kyoto']);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/destIndex=1/);
    await expect(page.locator('#trip-title')).toContainText('Kyoto');
  });

  test('the dashboard offers no trip stops', async ({ page }) => {
    await dashboard(page);
    await page.keyboard.press('Control+k');
    await field(page).fill('kyoto');
    await expect(rows(page)).toHaveText(['Search places and notes for "kyoto"']);
  });
});

test.describe('the demo pages keep the old shortcut', () => {
  for (const path of ['index.html', 'kyoto.html']) {
    test(`${path}: Ctrl+K focuses the search field and opens no dialog`, async ({ page }) => {
      await mockKeycloakLoggedIn(page);
      await stubMapThirdParty(page);
      await page.goto(path);
      await page.keyboard.press('Control+k');
      await expect(page.locator('search-bar input.search-input')).toBeFocused();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.locator('travel-nav .palette-trigger')).toHaveCount(0);
    });
  }
});

test.describe('command palette at 375 px', () => {
  test.use({ viewport: { width: 375, height: 740 } });

  test('opens as a bottom sheet that fits, with 44 px rows that run on tap', async ({ page }) => {
    await dashboard(page);
    await page.keyboard.press('Control+k');
    const panel = page.locator('.jp-palette-panel');
    await expect(panel).toBeVisible();
    const box = (await panel.boundingBox())!;
    expect(box.width).toBeLessThanOrEqual(375);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const heights = await rows(page).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    expect(heights.length).toBeGreaterThan(5);
    for (const h of heights) expect(h).toBeGreaterThanOrEqual(43.9);
    expect((await page.locator('.jp-sheet__close').boundingBox())!.height).toBeGreaterThanOrEqual(43.9);

    await field(page).fill('profile');
    await rows(page).first().click();
    await expect(page).toHaveURL(/profile\.html/);
  });

  test('the shortcut still works where the top bar has no room for the button', async ({ page }) => {
    await dashboard(page);
    await expect(page.locator('travel-nav .palette-trigger')).toBeHidden();
    await page.keyboard.press('Control+k');
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
  });
});
