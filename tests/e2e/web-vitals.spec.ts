import { test, expect, devices, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PAGES, settle, type PageCase } from './fixtures/layoutPages';
import { openStyleguide } from './fixtures/styleguidePage';
import { mockApi } from './fixtures/mockApi';
import { mockKeycloakLoggedOut } from './fixtures/mockKeycloak';
import { mockOpenMeteo } from './fixtures/mockOpenMeteo';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';

/**
 * Lab Web Vitals per view (docs/practices/web-vitals-budgets.md, workflow .github/workflows/web-vitals.yml): LCP, CLS, TBT,
 * an INP proxy and the bytes transferred from the app origin, on a cold load of each view of tests/e2e/visual.spec.ts (plus the
 * demo city page that motivates VITE_VT_EXPECT_MAP), with the e2e mocks (API, IdP, tiles, weather, news).
 *
 * Profile (scripts/web-vitals/budgets.json, `perfil`): a phone of 390 x 844 at 3x with touch, CPU slowed 4x and slow 4G
 * (150 ms, 1.6 Mibit/s down, 750 kibit/s up) through CDP, so Chromium only. The mocked API and IdP answers are fulfilled by
 * Playwright and are NOT slowed: what the network profile slows is the app itself (HTML, JS, CSS, fonts, images from the
 * preview server, gzip). Each repetition is its own test, so its own fresh context (cold cache, no service worker).
 *
 * It MEASURES, it never asserts a budget: each repetition writes a raw record <dir>/records/<view>-<rep>.json, and
 * scripts/web-vitals/summarize.mjs computes the medians and compares them with the budgets (exit 1 only past the margin).
 * A test fails only when its page does not open (a fixture that drifted); that view is then "sin dato" in the summary.
 *
 * Opt-in like ux-review.spec.ts: without WEB_VITALS_OUT it defines no tests, so the per-PR `chromium` run measures nothing.
 *
 *   cd tests && WEB_VITALS_OUT=/tmp/wv SKIP_REAL_AUTH=1 npx playwright test --project=chromium e2e/web-vitals.spec.ts --workers=1
 *   node ../scripts/web-vitals/summarize.mjs /tmp/wv /tmp/wv/summary.json
 *
 * Modes (environment):
 *   WEB_VITALS_VIEWS=landing,trip-city   only those views (names of budgets.json)
 *   WEB_VITALS_REPS=5                    repetitions per view (default: perfil.repeticiones)
 *   WEB_VITALS_LABEL=con-expect          a label written in every record. The VITE_VT_EXPECT_MAP measurement runs this spec
 *                                        twice, against a build without the flag (label sin-expect) and one with it
 *                                        (con-expect), and scripts/web-vitals/compare-ab.mjs compares the LCP. Each record says
 *                                        whether the page had #map and <link rel="expect">, so a run against the wrong build is
 *                                        refused by the comparison instead of reading as "no impact".
 *
 * Escrito, sin correr: no browser exists where it was written.
 */

interface Profile { ancho: number; alto: number; escala: number; cpu: number; latenciaMs: number; bajadaKbps: number; subidaKbps: number; repeticiones: number }
const BUDGETS = JSON.parse(readFileSync(resolve(__dirname, '../../scripts/web-vitals/budgets.json'), 'utf8')) as { perfil: Profile; vistas: Record<string, unknown> };
const P = BUDGETS.perfil;

const OUT = process.env['WEB_VITALS_OUT'];
const LABEL = process.env['WEB_VITALS_LABEL'] ?? 'pr';
const REPS = Number(process.env['WEB_VITALS_REPS'] || P.repeticiones);

test.use({
  storageState: { cookies: [], origins: [] },
  serviceWorkers: 'block',
  viewport: { width: P.ancho, height: P.alto },
  deviceScaleFactor: P.escala,
  isMobile: true,
  hasTouch: true,
  userAgent: devices['Pixel 7'].userAgent,
});

/** Observers installed before the page's own scripts, in every document (the mocked sign-in redirects): the last document wins. */
const INIT = `(() => {
  const m = window.__wv = { fcp: null, lcp: null, shifts: [], longtasks: [], events: [], last: 0,
    lcpSupported: typeof PerformanceObserver !== 'undefined' && (PerformanceObserver.supportedEntryTypes || []).includes('largest-contentful-paint') };
  const po = (type, cb, extra) => { try { new PerformanceObserver((l) => l.getEntries().forEach(cb)).observe(Object.assign({ type, buffered: true }, extra || {})); } catch (e) {} };
  po('paint', (e) => { if (e.name === 'first-contentful-paint') m.fcp = e.startTime; });
  po('largest-contentful-paint', (e) => { m.lcp = e.startTime; m.last = performance.now(); });
  po('layout-shift', (e) => { if (!e.hadRecentInput) { m.shifts.push({ t: e.startTime, v: e.value }); m.last = performance.now(); } });
  po('longtask', (e) => { m.longtasks.push({ s: e.startTime, d: e.duration }); });
  po('event', (e) => { if (e.interactionId > 0) m.events.push({ id: e.interactionId, d: e.duration }); }, { durationThreshold: 16 });
})();`;

interface Raw {
  fcp: number | null; lcp: number | null; lcpSupported: boolean;
  shifts: Array<{ t: number; v: number }>; longtasks: Array<{ s: number; d: number }>; events: Array<{ id: number; d: number }>;
}
declare global { interface Window { __wv: Raw & { last: number } } }

interface View {
  open: (page: Page) => Promise<void>;
  /** An interaction after the load (its Event Timing entry is the INP proxy). */
  interact?: (page: Page) => Promise<void>;
}

const layoutPage = (pc: PageCase) => async (page: Page) => {
  await pc.open(page);
  await settle(page, pc.signedIn);
};

// One opener per view of budgets.json; the product screens reuse the fixtures of ui-layout-lint and visual.spec.ts, with their
// preconditions, so a fixture that drifts into another screen fails here too.
const VIEWS: Record<string, View> = {
  'landing': { open: layoutPage(PAGES[0]!) },
  'dashboard': { open: layoutPage(PAGES[1]!) },
  'dialog-create-trip': {
    open: layoutPage(PAGES[1]!),
    interact: async (page) => {
      await page.locator('#new-trip-btn').click();
      await expect(page.locator('#create-trip-form')).toBeVisible();
    },
  },
  'trip-city': { open: layoutPage(PAGES[2]!) },
  'profile': { open: layoutPage(PAGES[3]!) },
  'editor-route': { open: layoutPage(PAGES[4]!) },
  'styleguide': { open: (page) => openStyleguide(page, P.ancho, 'light') },
  'city-tokyo': {
    open: async (page) => {
      await mockKeycloakLoggedOut(page);
      await stubMapThirdParty(page);
      await stubWidgetApis(page);
      await mockOpenMeteo(page);
      await mockApi(page, {});
      await page.goto('tokyo.html');
      await expect(page.locator('#day-selector button').first()).toBeVisible();
    },
  },
};

function requestedViews(): string[] {
  const all = Object.keys(BUDGETS.vistas);
  const missing = all.filter((v) => !VIEWS[v]);
  if (missing.length) throw new Error(`views of budgets.json without an opener in web-vitals.spec.ts: ${missing.join(', ')}`);
  const ids = (process.env['WEB_VITALS_VIEWS'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = ids.filter((v) => !all.includes(v));
  if (unknown.length) throw new Error(`WEB_VITALS_VIEWS must name views of scripts/web-vitals/budgets.json; got ${JSON.stringify(unknown)}`);
  if (!/^[a-z0-9-]{1,30}$/.test(LABEL)) throw new Error('WEB_VITALS_LABEL: lowercase letters, digits and dashes only');
  if (!Number.isInteger(REPS) || REPS < 1 || REPS > 15) throw new Error('WEB_VITALS_REPS: 1 to 15');
  return ids.length ? ids : all;
}

/**
 * Quiet: `load` fired, fonts loaded and no new LCP candidate or layout shift for `quietMs` (capped at `maxMs`). The signal is
 * the observers' own timestamp in the page, not a sleep in the test: a late font, widget or tile restarts the window.
 */
async function quiet(page: Page, quietMs = 2000, maxMs = 20000): Promise<void> {
  await page.evaluate(({ q, max }) => new Promise<void>((done) => {
    const start = performance.now();
    const tick = () => {
      const now = performance.now();
      if (now - start >= max || (document.readyState === 'complete' && now - Math.max(window.__wv.last, start) >= q)) done();
      else window.setTimeout(tick, 100);
    };
    document.fonts.ready.then(tick, tick);
  }), { q: quietMs, max: maxMs });
}

for (const view of OUT ? requestedViews() : []) {
  for (let rep = 0; rep < REPS; rep++) {
    test(`web-vitals: ${view} #${rep + 1} (${LABEL})`, async ({ page, baseURL }) => {
      test.setTimeout(120_000);
      const out = resolve(OUT as string, 'records');
      mkdirSync(out, { recursive: true });
      const origin = new URL(baseURL ?? 'http://localhost:5173/tplan/').origin;

      await page.addInitScript(INIT);
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Network.enable');
      // Bytes of the app origin only: the mocked API and IdP are other origins, and the tiles and widgets are stubbed.
      const urls = new Map<string, string>();
      let transferBytes = 0;
      cdp.on('Network.requestWillBeSent', (e) => { urls.set(e.requestId, e.request.url); });
      cdp.on('Network.loadingFinished', (e) => { if ((urls.get(e.requestId) ?? '').startsWith(origin)) transferBytes += e.encodedDataLength; });
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: P.cpu });
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false, latency: P.latenciaMs, downloadThroughput: (P.bajadaKbps * 1024) / 8, uploadThroughput: (P.subidaKbps * 1024) / 8,
      });

      const spec = VIEWS[view]!;
      await spec.open(page);
      await quiet(page);
      if (spec.interact) {
        await spec.interact(page);
        // Event Timing entries arrive after the next paint: wait for the interaction's own entry (none: no INP proxy).
        await expect.poll(() => page.evaluate(() => window.__wv.events.length), { timeout: 10_000 }).toBeGreaterThan(0).catch(() => undefined);
      }

      const raw = await page.evaluate(() => ({
        ...window.__wv,
        hasMap: !!document.getElementById('map'),
        expectTag: !!document.querySelector('link[rel="expect"]'),
      }));
      writeFileSync(resolve(out, `${view}-${rep}.json`), JSON.stringify({
        schema: 1,
        label: LABEL,
        view,
        rep,
        fcp: raw.fcp,
        lcp: raw.lcp,
        lcpSupported: raw.lcpSupported,
        shifts: raw.shifts,
        longtasks: raw.longtasks,
        events: raw.events,
        transferBytes,
        hasMap: raw.hasMap,
        expectTag: raw.expectTag,
      }));
      // Not a budget: a load that painted nothing is a broken harness, and the summary would read it as "sin dato".
      expect(raw.fcp, 'no first-contentful-paint: the page did not paint').not.toBeNull();
    });
  }
}
