import { test, expect, type Page } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedIn, mockKeycloakLoggedOut } from './fixtures/mockKeycloak';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';
import { japanTrip, routeOwnerTrip } from './fixtures/mockTripView';
import { layoutQuiet } from './fixtures/mobile';

/**
 * Back/forward cache regression guard (research/05 N3, P8). Measured restored on 5 of 5 pages today:
 * landing, city, dashboard, trip, profile. A phone user pressing Back expects the previous page
 * instantly, with its scroll and map where they left them; a single `unload` handler or a
 * `Cache-Control: no-store` document silently disables that on every browser.
 *
 * Two layers: (1) a real Back navigation in Chromium with bfcache enabled (the `perf` project removes
 * the automation switch that disables it) must restore the page and report no blocking reasons;
 * (2) static contracts on what ships: no `unload` / `beforeunload` listener in the entry scripts and
 * no `no-store` on any HTML page.
 *
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test bfcache --project=perf
 *
 * Runs only in the `perf` project (docs/CI-COST.md: not per PR).
 */

test.use({ storageState: { cookies: [], origins: [] } });

interface Case {
  name: string;
  url: string;
  setup: (page: Page) => Promise<void>;
}

const trip = japanTrip();
const CASES: Case[] = [
  { name: 'landing', url: 'index.html', setup: async (p) => { await mockKeycloakLoggedOut(p); } },
  { name: 'city', url: 'tokyo.html', setup: async (p) => { await mockKeycloakLoggedOut(p); } },
  { name: 'dashboard', url: 'dashboard.html', setup: async (p) => { await mockKeycloakLoggedIn(p); await mockApi(p, { trips: [trip] }); } },
  { name: 'trip', url: 'trip.html?tripId=11', setup: async (p) => { await mockKeycloakLoggedIn(p); await mockApi(p); await routeOwnerTrip(p, trip, {}); } },
  { name: 'profile', url: 'profile.html', setup: async (p) => { await mockKeycloakLoggedIn(p); await mockApi(p); } },
];

test.describe('Back restores the page from the bfcache', () => {
  for (const c of CASES) {
    test(`${c.name}: Back after leaving the page restores it`, async ({ page, browserName }) => {
      test.fixme(browserName !== 'chromium', 'notRestoredExplanations is a CDP feature');
      await c.setup(page);
      await stubMapThirdParty(page);
      await stubWidgetApis(page);

      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Page.enable');
      const notRestored: string[] = [];
      cdp.on('Page.backForwardCacheNotUsed', (e: { notRestoredExplanations: Array<{ type: string; reason: string }> }) => {
        for (const x of e.notRestoredExplanations) notRestored.push(`${x.type}:${x.reason}`);
      });

      await page.goto(c.url, { waitUntil: 'load' });
      await layoutQuiet(page, 500, 5000);
      // The marker lives in JS memory: it survives only if the SAME document comes back from the cache.
      await page.evaluate(() => {
        const w = window as unknown as { __bf: number; __pageshow: boolean[] };
        w.__bf = 1;
        w.__pageshow = [];
        window.addEventListener('pageshow', (e) => w.__pageshow.push(e.persisted));
      });

      await page.goto('privacy.html', { waitUntil: 'load' });
      await expect(page.locator('main, body').first()).toBeVisible();
      await page.goBack({ waitUntil: 'commit' });
      await expect.poll(() => page.evaluate(() => document.readyState)).toBe('complete');

      const restored = await page.evaluate(() => (window as unknown as { __bf?: number }).__bf === 1);
      expect(restored, `not restored from the bfcache; reasons: ${notRestored.join(', ') || 'none reported'}`).toBe(true);
      expect(notRestored, 'bfcache blocking reasons').toEqual([]);
      await expect.poll(() => page.evaluate(() => (window as unknown as { __pageshow: boolean[] }).__pageshow)).toContain(true);
    });
  }
});

test.describe('nothing ships that disables the bfcache', () => {
  const HTML = ['index', 'tokyo', 'dashboard', 'trip', 'trip-edit', 'profile', 'recover', 'privacy'];

  for (const name of HTML) {
    test(`${name}.html is not served with Cache-Control: no-store`, async ({ request }) => {
      const res = await request.get(`${name}.html`);
      expect(res.status()).toBe(200);
      expect(res.headers()['cache-control'] ?? '').not.toMatch(/no-store/i);
    });
  }

  test('entry scripts register no unload or beforeunload listener', async ({ request }) => {
    const offenders: string[] = [];
    const seen = new Set<string>();
    for (const name of HTML) {
      const html = await (await request.get(`${name}.html`)).text();
      for (const m of html.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"/g)) {
        const src = m[1]!;
        if (seen.has(src)) continue;
        seen.add(src);
        const url = new URL(src, new URL(`${name}.html`, process.env.E2E_BASE_URL ?? 'http://localhost:5173/tplan/')).toString();
        const js = await (await request.get(url)).text();
        // Entry scripts only (vendor chunks are reached through them). The runtime Back test above
        // is the check that covers everything the page actually loads.
        // `unload` is forbidden everywhere. `beforeunload` is the editor's "unsaved changes" guard
        // (src/pages/trip-edit/app.ts) and is allowed there only: a data-loss guard on a form, and the
        // editor is not a page people press Back to from a map.
        const pattern = name === 'trip-edit' ? /addEventListener\(\s*["']unload["']|\bonunload\s*=/ : /addEventListener\(\s*["'](unload|beforeunload)["']|\bon(unload|beforeunload)\s*=/;
        if (pattern.test(js)) offenders.push(`${name}.html -> ${src}`);
      }
    }
    expect(offenders, 'scripts with an unload/beforeunload handler (bfcache killer)').toEqual([]);
  });
});
