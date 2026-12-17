import { test, expect, type Browser, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';
import { japanTrip, singleCityTrip, noCoordsTrip, routeOwnerTrip } from './fixtures/mockTripView';

/**
 * The trip page in Spanish (I18N-01 step 5): overview and city view, header, cards, weather and news frames, the
 * calendar panel, error states and 320 px. Needs a build with VITE_SPANISH_UI=true (Spanish is off in public
 * builds). Only the contexts created here ask for Spanish; the rest of the suite keeps asserting English.
 * The demo text of the trip (city names, notes) is the owner's data and stays as written. Hermetic (mocked
 * Keycloak, API and tiles).
 *
 *   VITE_SPANISH_UI=true npm run build --workspace=frontend && npm run preview --workspace=frontend
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test trip-es --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

const ENGLISH_ANCHORS = [
  'Cities', 'Getting around', 'Getting here and moving on', 'Filter by day', 'Activities', 'Legend', 'Weather', 'News and events',
  'Copy public link', 'Edit trip', 'Add to calendar', 'No location yet', 'Loading trip', 'Skip to main content', 'Privacy',
  'Directions', 'View on Maps', 'Nothing planned', 'Try again',
];

async function spanishPage(browser: Browser, locale = 'es-ES', viewport?: { width: number; height: number }) {
  const context = await browser.newContext({ locale, storageState: { cookies: [], origins: [] }, ...(viewport ? { viewport } : {}) });
  const page = await context.newPage();
  return { page, close: () => context.close() };
}

async function openOwner(page: Page, trip: unknown, url: string): Promise<void> {
  await mockKeycloakLoggedIn(page);
  await mockApi(page);
  await stubMapThirdParty(page);
  await routeOwnerTrip(page, trip);
  await page.goto(url);
}

const cards = (page: Page) => page.locator('#overview-cities .city-card');
const body = (page: Page) => page.locator('#main-content, .skip-link, .site-footer');

test.describe('trip page in Spanish', () => {
  test('overview: lang, title, header, counts, cards and map text are Spanish', async ({ browser }) => {
    const { page, close } = await spanishPage(browser);
    try {
      await openOwner(page, japanTrip(), 'trip.html?tripId=11');
      await expect(cards(page)).toHaveCount(5);
      await expect(page.locator('html')).toHaveAttribute('lang', 'es');
      await expect(page).toHaveTitle('Japan 2027 – Itinerario');
      await expect(page.locator('#trip-stats li')).toHaveText(['5 ciudades', '14 días', '12 lugares']);
      await expect(cards(page).nth(0).locator('small')).toContainText('4 días · 6 lugares') /* stay days, first to last day inclusive (PRD-01) */;
      await expect(cards(page).nth(4).locator('strong')).toHaveText('Tokyo (regreso)');
      await expect(page.locator('#overview-cities-title')).toHaveText('Ciudades');
      await expect(page.locator('#overview-map-slot #map')).toHaveAttribute('aria-label', 'Mapa de Japan 2027');
      await expect(page.locator('#trip-back')).toHaveText('Mis viajes');
      await expect(page.locator('#trip-chip')).toHaveText(/^En \d+ días$/);
      await expect(page.locator('#copy-link-btn')).toHaveText('Copiar enlace público');
      await expect(page.locator('#trip-edit-link')).toHaveText('Editar viaje');
      await expect(page.locator('travel-nav')).toHaveAttribute('lang', 'es');
      const text = (await body(page).allInnerTexts()).join('\n');
      for (const word of ENGLISH_ANCHORS) expect(text, `"${word}" is still English`).not.toMatch(new RegExp(`\\b${word}\\b`));
    } finally {
      await close();
    }
  });

  test('a city: tabs, day filter, legend, weather and news frames, calendar panel', async ({ browser }) => {
    const { page, close } = await spanishPage(browser);
    try {
      await openOwner(page, japanTrip(), 'trip.html?tripId=11&destIndex=0');
      await expect(page.locator('#view-city')).toBeVisible();
      await expect(page.locator('#dest-tabs')).toHaveAttribute('aria-label', 'Ciudades de este viaje');
      await expect(page.locator('#day-selector')).toHaveAttribute('aria-label', 'Filtrar por día');
      await expect(page.locator('#legend-grid')).toHaveAttribute('aria-label', 'Lista de actividades por día');
      await expect(page.locator('#hotel-btn')).toHaveAttribute('aria-label', 'Centrar el mapa en el hotel');
      await expect(page.locator('.legend h2')).toHaveText('Actividades');
      await expect(page.locator('#trip-weather-title')).toHaveText('Clima en Tokyo');
      await expect(page.locator('#weather-title')).toHaveText('Clima y pronóstico');
      await expect(page.locator('#trip-feed-title')).toHaveText('Noticias y eventos en Tokyo');
      await expect(page.locator('#news-title')).toHaveText('Noticias');
      await expect(page.locator('#calendar-toggle')).toHaveText('Agregar al calendario');
      await expect(page).toHaveTitle('Tokyo · Japan 2027 – Itinerario');
      const text = (await body(page).allInnerTexts()).join('\n');
      for (const word of ENGLISH_ANCHORS) expect(text, `"${word}" is still English`).not.toMatch(new RegExp(`\\b${word}\\b`));
    } finally {
      await close();
    }
  });

  test('cities without a location say so in Spanish', async ({ browser }) => {
    const { page, close } = await spanishPage(browser, 'es-AR');
    try {
      await openOwner(page, noCoordsTrip, 'trip.html?tripId=14');
      await expect(page.locator('#overview-map-note')).toHaveText('2 de 4 ciudades no tienen ubicación todavía y no están en el mapa.');
    } finally {
      await close();
    }
  });

  test('errors by status: not found, and a trip that cannot be loaded, in Spanish', async ({ browser }) => {
    const { page, close } = await spanishPage(browser);
    try {
      await mockKeycloakLoggedIn(page);
      await mockApi(page);
      await stubMapThirdParty(page);
      await page.route('**/api/trips/99', (route) =>
        route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ success: false, error: 'Not found', code: 'not_found' }) }));
      await page.goto('trip.html?tripId=99');
      await expect(page.getByRole('alert')).toContainText('No se encontró el viaje');
      await expect(page.getByRole('alert')).toContainText('Este viaje no existe, o no tenés acceso a él');
      await expect(page.getByRole('alert')).not.toContainText('Not found');
      await expect(page.getByRole('link', { name: 'Volver a Mis viajes' })).toBeVisible();
      await expect(page).toHaveTitle('No se encontró el viaje – Itinerario');
    } finally {
      await close();
    }
  });

  test('320 px: no horizontal overflow in the overview or in a city', async ({ browser }) => {
    const { page, close } = await spanishPage(browser, 'es-ES', { width: 320, height: 700 });
    try {
      await openOwner(page, japanTrip(), 'trip.html?tripId=11');
      await expect(cards(page)).toHaveCount(5);
      const overview = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overview).toBeLessThanOrEqual(0);
      await page.goto('trip.html?tripId=11&destIndex=0');
      await expect(page.locator('#view-city')).toBeVisible();
      const city = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(city).toBeLessThanOrEqual(0);
    } finally {
      await close();
    }
  });
});

test.describe('trip page keeps English by default', () => {
  test('an en-US browser gets lang="en" and the English the rest of the suite asserts', async ({ browser }) => {
    const { page, close } = await spanishPage(browser, 'en-US');
    try {
      await openOwner(page, singleCityTrip, 'trip.html?tripId=12');
      await expect(page.locator('html')).toHaveAttribute('lang', 'en');
      await expect(page.locator('#trip-stats li').first()).toHaveText('1 city');
      await expect(page.locator('#overview-cities-title')).toHaveText('Cities');
    } finally {
      await close();
    }
  });
});
