import { test, expect, type Page } from '@playwright/test';
import { mockKeycloakLoggedIn, mockKeycloakLoggedOut } from './fixtures/mockKeycloak';
import { mockApi, type ApiCall } from './fixtures/mockApi';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';
import { createHash } from 'node:crypto';
import { mockTrip } from './fixtures/mockTrip';
import { unfoldWidgets } from './fixtures/widgetFold';

// SEC-04 follow-up (20-CSP-FOLLOWUP.md). The build injects a CSP <meta> into every page.
// It used to omit the API origin from connect-src, so an enforcing browser blocked every
// trip fetch. This spec runs with the CSP ENFORCED (no bypassCSP): the API, Keycloak and
// third parties are mocked at the network layer, which the browser only reaches after the
// policy has allowed the request. Any securitypolicyviolation, or a console report of a
// blocked request or an ignored/invalid source, fails the test.

// Root-relative values mean the same-origin selfhost build (SELFHOST_SAME_ORIGIN=1 or VITE_API_URL=/api).
const SAME_ORIGIN = (process.env.VITE_API_URL ?? '').startsWith('/') || process.env.SELFHOST_SAME_ORIGIN === '1';
const API_ORIGIN = SAME_ORIGIN ? '' : new URL(process.env.VITE_API_URL ?? 'http://localhost:8787/api').origin;
const KEYCLOAK_ORIGIN = SAME_ORIGIN ? '' : new URL(process.env.VITE_KEYCLOAK_URL ?? 'http://localhost:8080').origin;

const CITY_PAGES = ['tokyo', 'nagoya', 'takayama', 'kyoto', 'osaka', 'naoshima', 'hakone', 'tokyo2'];
const AUTH_PAGES = ['dashboard', 'profile', 'trip', 'trip-edit'];
const ALL_PAGES = ['index', ...CITY_PAGES, ...AUTH_PAGES, 'recover'];

test.use({ storageState: { cookies: [], origins: [] } });

interface CspProbe {
  violations: () => Promise<string[]>;
  apiCalls: ApiCall[];
}

async function armPage(page: Page, auth: 'in' | 'out'): Promise<CspProbe> {
  const consoleReports: string[] = [];
  page.on('console', (msg) => {
    if (/Content Security Policy|violates the following|Refused to/i.test(msg.text())) consoleReports.push(msg.text());
  });
  await page.addInitScript(() => {
    const w = window as unknown as { __cspViolations: string[] };
    w.__cspViolations = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      w.__cspViolations.push(`${e.effectiveDirective} blocked ${e.blockedURI} (${e.sourceFile}:${e.lineNumber})`);
    });
  });
  if (auth === 'in') await mockKeycloakLoggedIn(page);
  else await mockKeycloakLoggedOut(page);
  const apiCalls = await mockApi(page);
  await stubMapThirdParty(page);
  await stubWidgetApis(page);

  return {
    apiCalls,
    violations: async () => {
      const fromEvents = await page.evaluate(
        () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
      );
      return [...fromEvents, ...consoleReports];
    },
  };
}

async function expectPolicyInPage(page: Page): Promise<void> {
  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  expect(csp).toContain("default-src 'none'");
  const connectSrc = csp!.split(';').map((d) => d.trim()).find((d) => d.startsWith('connect-src ')) ?? '';
  // Same-origin build (VITE_API_URL=/api, VITE_KEYCLOAK_URL=/auth, HOST-FE-01): 'self' covers both, so no
  // origin of ours may be listed (and no localhost default may leak in).
  if (SAME_ORIGIN) {
    expect(connectSrc.split(' ')).toContain("'self'");
    expect(connectSrc).not.toMatch(/localhost|127\.0\.0\.1/);
    return;
  }
  expect(connectSrc.split(' ')).toContain(API_ORIGIN);
  expect(connectSrc.split(' ')).toContain(KEYCLOAK_ORIGIN);
}

async function expectMapAndWidgets(page: Page): Promise<void> {
  // Bundled Leaflet JS + CSS: tiles are placed (and load) only when leaflet.css applies.
  await expect(page.locator('#map.leaflet-container')).toBeVisible();
  await expect(page.locator('#map img.leaflet-tile-loaded').first()).toBeVisible();
  await expect(page.locator('#map .leaflet-pane').first()).toHaveCSS('position', 'absolute');
  await expect(page.locator('#map .leaflet-marker-icon').first()).toBeVisible();
}

test.describe('Content-Security-Policy is enforced without violations', () => {
  test('index.html (guest landing)', async ({ page }) => {
    const probe = await armPage(page, 'out');
    await page.goto('index.html');
    await expect(page.locator('#landing-hero')).toBeVisible();
    await expectPolicyInPage(page);
    await page.waitForLoadState('networkidle');
    expect(await probe.violations()).toEqual([]);
  });

  for (const city of CITY_PAGES) {
    test(`${city}.html renders map and widgets`, async ({ page }) => {
      const probe = await armPage(page, 'out');
      await page.goto(`${city}.html`);
      await expectPolicyInPage(page);
      await expectMapAndWidgets(page);
      // Weather (Open-Meteo) and news (RSS proxy) fetches passed connect-src. The widgets
      // load lazily once scrolled into view.
      await page.locator('.widgets-section').scrollIntoViewIfNeeded();
      await expect(page.locator('#widget-weather .weather-temp')).toHaveText('12°');
      await unfoldWidgets(page); // closed on a phone: tap the summary like a person
      await expect(page.locator('#widget-news .widget-link').first()).toBeVisible();
      await page.waitForLoadState('networkidle');
      expect(await probe.violations()).toEqual([]);
    });
  }

  test('dashboard.html loads trips from the API', async ({ page }) => {
    const probe = await armPage(page, 'in');
    await page.goto('dashboard.html');
    await expectPolicyInPage(page);
    // Only reachable if connect-src allows the API origin.
    await expect(page.locator('.trip-card')).toHaveCount(1);
    await expect(page.locator('.trip-card').first()).toContainText(mockTrip.name);
    expect(probe.apiCalls.some((c) => c.method === 'GET' && c.path === '/trips')).toBe(true);
    await page.waitForLoadState('networkidle');
    expect(await probe.violations()).toEqual([]);
  });

  test('trip.html loads a trip from the API and renders its map', async ({ page }) => {
    const probe = await armPage(page, 'in');
    await page.goto(`trip.html?tripId=${mockTrip.id}`);
    await expectPolicyInPage(page);
    await expect(page.locator('#trip-title')).toHaveText(mockTrip.name);
    await expectMapAndWidgets(page);
    expect(probe.apiCalls.some((c) => c.path === `/trips/${mockTrip.id}`)).toBe(true);
    await page.waitForLoadState('networkidle');
    expect(await probe.violations()).toEqual([]);
  });

  test('trip-edit.html loads the trip into the editor', async ({ page }) => {
    const probe = await armPage(page, 'in');
    await page.goto(`trip-edit.html?tripId=${mockTrip.id}#trip`);
    await expectPolicyInPage(page);
    await expect(page.locator('#trip-name')).toHaveValue(mockTrip.name);
    await page.waitForLoadState('networkidle');
    expect(await probe.violations()).toEqual([]);
  });

  test('profile.html reaches the API and the Keycloak account API', async ({ page }) => {
    const probe = await armPage(page, 'in');
    const accountCall = page.waitForRequest(/\/realms\/[^/]+\/account\/credentials/);
    await page.goto('profile.html');
    await expectPolicyInPage(page);
    // "Test" (first name) only comes from GET /users/me; the token carries "Test User".
    await expect(page.locator('#profile-name')).toHaveText('Test');
    await accountCall;
    await page.waitForLoadState('networkidle');
    expect(await probe.violations()).toEqual([]);
  });

  test('service worker registers under worker-src', async ({ page }) => {
    const probe = await armPage(page, 'out');
    await page.goto('index.html');
    const scope = await page.evaluate(async () => (await navigator.serviceWorker.ready).scope);
    // The scope is the app's base path: /tplan/ on Pages, / when served by the kit (E2E_BASE_PATH).
    expect(new URL(scope).pathname).toBe(process.env.E2E_BASE_PATH ?? '/tplan/');
    expect(await probe.violations()).toEqual([]);
  });
});

// SESS-AUDIT-05: script-src has no 'unsafe-inline'. The one inline script (theme/font bootstrap)
// is allowed by hash, computed at build time from the final HTML of each page.
test.describe('script-src: no unsafe-inline, every inline script covered, injected script blocked', () => {
  function scriptSrc(csp: string): string {
    return csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('script-src ')) ?? '';
  }

  function url(name: string): string {
    if (name === 'trip') return `trip.html?tripId=${mockTrip.id}`;
    if (name === 'trip-edit') return `trip-edit.html?tripId=${mockTrip.id}#trip`;
    return `${name}.html`;
  }

  for (const name of ALL_PAGES) {
    test(`${name}.html: built page is covered by its own policy and loads without violations`, async ({ page }) => {
      const probe = await armPage(page, AUTH_PAGES.includes(name) ? 'in' : 'out');
      // The inline bootstrap applies the system theme before first paint; asking for dark makes its effect visible.
      await page.emulateMedia({ colorScheme: 'dark' });
      const response = await page.goto(url(name));
      const html = await response!.text();

      const csp = (/http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(html) ?? [])[1] ?? '';
      const policy = scriptSrc(csp);
      expect(policy, 'built page carries a script-src').not.toBe('');
      expect(policy).not.toContain('unsafe-inline');
      expect(policy).not.toContain('unsafe-hashes');
      expect(csp, 'frame-ancestors is ignored in a meta policy').not.toContain('frame-ancestors');

      // Every executable inline script must have its hash in the policy; no inline handlers.
      const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(
        (m) => !/\ssrc=/.test(` ${m[1]}`) && !/type="(?!module)[^"]*"/.test(m[1]!),
      );
      for (const m of inline) {
        const hash = `'sha256-${createHash('sha256').update(m[2]!, 'utf8').digest('base64')}'`;
        expect(policy, 'inline script hash in script-src').toContain(hash);
      }
      expect(html.replace(/<script\b[\s\S]*?<\/script>/gi, '')).not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/i);

      await page.waitForLoadState('networkidle');
      // The hashed bootstrap really ran under enforcement: it set the theme from the system preference.
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      expect(await probe.violations()).toEqual([]);
    });
  }

  test('an injected inline script and an inline handler are blocked', async ({ page }) => {
    const probe = await armPage(page, 'out');
    await page.goto('tokyo.html');
    await expect(page.locator('#map.leaflet-container')).toBeVisible();
    await page.evaluate(() => {
      const s = document.createElement('script');
      s.textContent = 'window.__injected = true';
      document.body.appendChild(s);
      const d = document.createElement('div');
      d.innerHTML = '<img src="data:," onerror="window.__injected = true">';
      document.body.appendChild(d);
    });
    await expect
      .poll(async () => (await probe.violations()).filter((v) => v.startsWith('script-src')).length)
      .toBeGreaterThanOrEqual(1);
    expect(await page.evaluate(() => (window as unknown as { __injected?: boolean }).__injected)).toBeUndefined();
  });
});
