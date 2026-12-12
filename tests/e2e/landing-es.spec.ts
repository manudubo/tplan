import { test, expect, type Browser, type Page } from '@playwright/test';
import { AXE, AXE_MISSING, blockingViolations, runAxe } from './fixtures/axe';
import { mockKeycloakLoggedOut } from './fixtures/mockKeycloak';
import { stubMapThirdParty } from './fixtures/mockThirdParty';

/**
 * The landing page and the demo city pages in Spanish (I18N-01 step 4, the rest): hero, demo, countdown, city cards, the city
 * shell, the map's legend and popups, the widgets frames, 320 px, and axe-core in es-ES (light and dark) on the landing
 * page and a city. Needs a build with VITE_SPANISH_UI=true (Spanish is off in public builds). The itinerary (city,
 * activity and hotel names, notes) is data and stays as written. Hermetic (mocked Keycloak, tiles and feeds).
 *
 *   VITE_SPANISH_UI=true npm run build --workspace=frontend && npm run preview --workspace=frontend
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test landing-es --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

const ENGLISH_ANCHORS = [
  'Your next trip', 'perfectly planned', 'Sign up', 'Sign in', 'See a sample itinerary', 'Until the trip', 'Cities', 'Activities',
  'Local Information', 'Weather & Forecast', 'Go to hotel', 'Activity legend', 'Filter by day', 'Skip to main content', 'Privacy',
];


async function spanishPage(browser: Browser, viewport?: { width: number; height: number }) {
  const context = await browser.newContext({ locale: 'es-ES', storageState: { cookies: [], origins: [] }, ...(viewport ? { viewport } : {}) });
  const page = await context.newPage();
  await mockKeycloakLoggedOut(page);
  await stubMapThirdParty(page);
  return { page, close: () => context.close() };
}

const bodyText = (page: Page) => page.locator('#main-content, .skip-link, .site-footer').allInnerTexts().then((t) => t.join('\n'));

test.describe('landing page in Spanish', () => {
  test('lang, hero, demo, countdown and city cards', async ({ browser }) => {
    const { page, close } = await spanishPage(browser);
    try {
      // Before the demo itinerary's first day (22 Feb 2026), so the countdown is there to read (UX-13).
      await page.clock.install({ time: new Date(2026, 0, 10, 9, 0, 0) });
      await page.goto('');
      await expect(page.locator('#landing-hero')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('lang', 'es');
      await expect(page.locator('.landing-title')).toHaveText(/Tu próximo viaje,\s*perfectamente planificado\./);
      await expect(page.locator('.landing-tagline')).toContainText('cualquier viaje');
      await expect(page.locator('#landing-login-btn')).toHaveText('Iniciar sesión');
      await expect(page.locator('#landing-demo-link')).toHaveText('Ver un itinerario de ejemplo');
      await expect(page.locator('.demo-section-title')).toHaveText('Viaje de ejemplo: Japón 2026');
      await expect(page.locator('#demo-countdown-title')).toHaveText('Hasta el viaje');
      await expect(page.locator('.countdown-label')).toHaveText(['días', 'horas', 'min']);
      await expect(page.locator('#cd-sr')).toHaveText(/^\d+ días?, \d+ horas? y \d+ minutos? para el viaje$/);
      await expect(page.locator('#overview-cities-title')).toHaveText('Ciudades');
      await expect(page.locator('#overview-cities small').first()).toHaveText('22 feb – 1 mar');
      await expect(page.locator('#overview-cities .city-card strong').first()).toHaveText('Tokyo'); // data
      const text = await bodyText(page);
      for (const anchor of ENGLISH_ANCHORS) expect(text, anchor).not.toContain(anchor);
    } finally { await close(); }
  });

  test('320 px: no horizontal scroll', async ({ browser }) => {
    const { page, close } = await spanishPage(browser, { width: 320, height: 700 });
    try {
      await page.goto('');
      await expect(page.locator('#landing-hero')).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    } finally { await close(); }
  });
});

test.describe('demo city page in Spanish', () => {
  test('shell, day filter, legend, popup and widgets', async ({ browser }) => {
    const { page, close } = await spanishPage(browser);
    try {
      await page.goto('kyoto.html');
      await expect(page.locator('#map.leaflet-container')).toBeVisible();
      await expect(page.locator('html')).toHaveAttribute('lang', 'es');
      await expect(page.locator('.header p')).toHaveText('8–13 mar 2026 · 6 días');
      await expect(page.locator('h1')).toHaveText('Kyoto'); // data
      await expect(page).toHaveTitle('Kyoto – Japón 2026'); // UX-13: the static title is the English fallback
      await expect(page.locator('.legend h2')).toHaveText('Actividades');
      await expect(page.locator('#map')).toHaveAttribute('aria-label', 'Mapa de Kyoto');
      await expect(page.locator('#hotel-btn')).toHaveAttribute('aria-label', 'Centrar el mapa en el hotel');
      await expect(page.locator('#day-selector')).toHaveAttribute('aria-label', 'Filtrar por día');
      await expect(page.locator('#day-selector .day-btn').first()).toHaveText(/^(Dom|Lun|Mar|Mié|Jue|Vie|Sáb) \d+$/);
      await expect(page.locator('#legend-grid .day-group-label').first()).toHaveText(/^(Dom|Lun|Mar|Mié|Jue|Vie|Sáb) \d+$/);
      await expect(page.locator('.widgets-title')).toHaveText('Información local: Kyoto');
      await expect(page.locator('#weather-title')).toHaveText('Clima y pronóstico');
      await page.locator('#legend-grid .legend-item').first().scrollIntoViewIfNeeded();
      const text = await bodyText(page);
      for (const anchor of ENGLISH_ANCHORS) expect(text, anchor).not.toContain(anchor);
    } finally { await close(); }
  });
});

test.describe('axe in es-ES', () => {
  test.fixme(!AXE, AXE_MISSING);
  for (const [name, path, ready] of [
    ['landing', '', '#landing-hero'],
    ['city', 'kyoto.html', '#map.leaflet-container'],
  ] as const) {
    // Which control a marker meets (attribution link, expand button, zoom bar) depends on fonts and the viewport, so a
    // laptop and a runner disagreed on kyoto alone. Every city page, at phone, tablet and desktop widths, at its own start
    // zoom: markers are kept out of the controls and apart from each other by the declutter pass (src/modules/declutter.ts).
    if (name === 'city') {
      for (const city of ['tokyo', 'nagoya', 'takayama', 'kyoto', 'osaka', 'naoshima', 'hakone', 'tokyo2']) {
        test(`${city}: every marker passes target-size at 320, 375, 768 and 1280 px`, async ({ browser }) => {
          const failures: string[] = [];
          for (const [width, height] of [[320, 640], [375, 740], [768, 1024], [1280, 800]]) {
            const { page, close } = await spanishPage(browser, { width, height });
            try {
              await page.emulateMedia({ reducedMotion: 'reduce' });
              await page.goto(`${city}.html`);
              await expect(page.locator(ready)).toBeVisible();
              await expect(page.locator('.leaflet-marker-icon').first()).toBeVisible();
              await page.evaluate(AXE!);
              const nodes = await page.evaluate(async () => {
                const axe = (window as unknown as { axe: { run: (c: unknown, o: unknown) => Promise<{ violations: Array<{ nodes: Array<{ target: string[] }> }> }> } }).axe;
                const res = await axe.run(document, { runOnly: ['target-size'] });
                return res.violations.flatMap((v) => v.nodes.map((n) => n.target.join(' ')));
              });
              if (nodes.length) failures.push(`${width}px: ${nodes.join(' ; ')}`);
            } finally { await close(); }
          }
          expect(failures, failures.join('\n')).toEqual([]);
        });
      }
    }
    for (const scheme of ['light', 'dark'] as const) {
      test(`${name} ${scheme}: no serious or critical violations`, async ({ browser }, testInfo) => {
        const { page, close } = await spanishPage(browser, { width: 375, height: 740 });
        try {
          await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
          await page.goto(path);
          await expect(page.locator(ready)).toBeVisible();
          const violations = blockingViolations(await runAxe(page), testInfo);
          expect(violations, JSON.stringify(violations, null, 2)).toEqual([]);
        } finally { await close(); }
      });
    }
  }
});
