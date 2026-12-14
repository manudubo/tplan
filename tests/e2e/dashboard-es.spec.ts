import { test, expect, type Browser, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { japanTrip, activeTrip, upcomingTrip, pastTrip, undatedTrip } from './fixtures/mockTripView';

/**
 * The dashboard in Spanish (I18N-01, docs/design/I18N-APP.md): a browser that asks for Spanish gets
 * `<html lang="es">`, Spanish text and Spanish dates; every other browser (the CI projects send en-US)
 * keeps English, which is what the rest of the suite asserts. The projects of playwright.config.ts never set a
 * Spanish locale: only the contexts created here do. Hermetic (mocked Keycloak + API).
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test dashboard-es --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

/** English words that must not survive inside the migrated areas of the page (the nav bar and search are not migrated yet). */
const ENGLISH_ANCHORS = [
  'In progress', 'Upcoming', 'Past trips', 'No dates yet', 'Try again', 'Create your first trip', 'See the demo',
  'Plan your first trip', 'New Trip', 'Create trip', 'Trip name', 'Start date', 'End date', 'Cancel', 'Edit', 'Public',
  'Skip to main content', 'Privacy', 'Loading your trips',
];

async function spanishPage(browser: Browser, locale = 'es-ES', viewport?: { width: number; height: number }): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ locale, storageState: { cookies: [], origins: [] }, ...(viewport ? { viewport } : {}) });
  const page = await context.newPage();
  return { page, close: () => context.close() };
}

async function open(page: Page, trips: unknown[]): Promise<void> {
  await mockKeycloakLoggedIn(page);
  await mockApi(page, { trips });
  await stubMapThirdParty(page);
  await page.goto('dashboard.html');
}

const areas = (page: Page) => page.locator('#main-content, #create-trip-overlay, .skip-link, .site-footer');

test.describe('dashboard in Spanish', () => {
  test('lang, title and trip cards are Spanish, with dates formatted for Spanish', async ({ browser }) => {
    const { page, close } = await spanishPage(browser);
    try {
      await open(page, [japanTrip(), activeTrip, upcomingTrip(5), undatedTrip, pastTrip]);
      await expect(page.locator('html')).toHaveAttribute('lang', 'es');
      await expect(page).toHaveTitle('Mis viajes');
      await expect(page.locator('#trips-grid h2')).toHaveText(['Próximos', 'Sin fechas', 'Viajes pasados']); // the in-progress trip lives in the banner only
      const japan = page.locator('#trips-grid .trip-card', { hasText: 'Japan 2027' }).first();
      await expect(japan.locator('.trip-card-meta li')).toHaveText(['5 ciudades', '14 días', '12 lugares']);
      await expect(japan.locator('.trip-card-badge--phase')).toHaveText('En 40 días');
      await expect(japan.locator('.trip-card-badge--public')).toHaveText('Público');
      await expect(japan.getByRole('button', { name: 'Más acciones para Japan 2027' })).toBeVisible();
      // Spanish month abbreviations, not English ones ("mar"/"abr"... never "Mar"/"Apr" with a capital).
      await expect(japan.locator('.trip-card-dates')).toHaveText(/\d{1,2} [a-z]{3,4}\.? \d{4} – \d{1,2} [a-z]{3,4}\.? \d{4}/);
      await expect(page.locator('#today-widget h2')).toHaveText(/está en marcha$/);
    } finally {
      await close();
    }
  });

  test('no English anchor text is left in the migrated areas (empty state, create dialog)', async ({ browser }) => {
    const { page, close } = await spanishPage(browser, 'es-AR');
    try {
      await open(page, []);
      await expect(page.locator('#trips-grid h2')).toHaveText('Planificá tu primer viaje');
      await page.locator('#empty-state-create-btn').click();
      await expect(page.locator('#create-trip-overlay')).toBeVisible();
      const text = await areas(page).allInnerTexts();
      const shown = text.join('\n');
      // Whole words only: "Cancel" is inside "Cancelar".
      for (const word of ENGLISH_ANCHORS) expect(shown, `"${word}" is still English`).not.toMatch(new RegExp(`\\b${word}\\b`));
      await expect(page.locator('#trip-name')).toHaveAttribute('placeholder', 'p. ej., Verano en Portugal');
    } finally {
      await close();
    }
  });

  test('the create dialog validates in Spanish', async ({ browser }) => {
    const { page, close } = await spanishPage(browser);
    try {
      await open(page, []);
      await page.locator('#empty-state-create-btn').click();
      await page.locator('#create-trip-form [type="submit"]').click();
      await expect(page.locator('#trip-dest-error')).toHaveText('Elegí a dónde vas, o escribí un nombre para el viaje.'); // REF-03
      await page.locator('#trip-name').fill('Japón');
      await page.getByRole('button', { name: 'Elegir fechas' }).click();
      await page.locator('#trip-start').fill('2027-03-09');
      await page.locator('#trip-end').fill('2027-03-01');
      await page.locator('#create-trip-form [type="submit"]').click();
      await expect(page.locator('#trip-end-error')).toHaveText('El viaje no puede terminar antes de empezar.');
    } finally {
      await close();
    }
  });

  test('API down: the error state is Spanish and the server text is never shown', async ({ browser }) => {
    const { page, close } = await spanishPage(browser);
    try {
      await mockKeycloakLoggedIn(page);
      await mockApi(page, { trips: [] });
      await page.route('**/api/trips', (route) =>
        route.request().method() === 'GET'
          ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ success: false, error: 'Internal server error', code: 'internal_error' }) })
          : route.fallback(),
      );
      await stubMapThirdParty(page);
      await page.goto('dashboard.html');
      await expect(page.locator('#trips-error h2')).toHaveText('No pudimos cargar tus viajes');
      await expect(page.locator('#trips-retry-btn')).toHaveText('Reintentar');
      await expect(page.locator('#trips-error')).not.toContainText('Internal server error');
    } finally {
      await close();
    }
  });

  test('320 px: Spanish text does not overflow horizontally', async ({ browser }) => {
    const { page, close } = await spanishPage(browser, 'es-ES', { width: 320, height: 700 });
    try {
      await open(page, [japanTrip(), activeTrip]);
      await expect(page.locator('#trips-grid .trip-card').first()).toBeVisible();
      await page.locator('#new-trip-btn').click();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    } finally {
      await close();
    }
  });
});

test.describe('dashboard keeps English by default', () => {
  test('an en-US browser gets lang="en" and the English words the rest of the suite asserts', async ({ browser }) => {
    const { page, close } = await spanishPage(browser, 'en-US');
    try {
      await open(page, [activeTrip, upcomingTrip(5)]);
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
      await expect(page).toHaveTitle('My Trips');
      await expect(page.locator('#trips-grid h2')).toHaveCount(0); // banner holds the active trip; one group left needs no heading
    } finally {
      await close();
    }
  });

  test('a browser with an unsupported language also gets English', async ({ browser }) => {
    const { page, close } = await spanishPage(browser, 'fr-FR');
    try {
      await open(page, []);
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
      await expect(page.locator('#trips-grid h2')).toHaveText('Plan your first trip');
    } finally {
      await close();
    }
  });
});
