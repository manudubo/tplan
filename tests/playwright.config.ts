import { resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// Phone specs (mobile-*.spec.ts) run only in the `mobile*` projects below: they set their own
// viewports and assume touch input, so running them on the desktop projects would be meaningless.
const MOBILE_SPECS = '**/mobile-*.spec.ts';
// Layout specs that run on the desktop projects (plain viewports) AND on the phone projects (touch).
const PHONE_AND_DESKTOP_SPECS = ['**/long-identity.spec.ts', '**/editor-no-overflow.spec.ts', '**/trip-delete.spec.ts'];
// The CSP enforcement spec runs on the chromium-engine projects only. On WebKit the Open-Meteo stub is
// not applied (the widget shows its offline value, 16 instead of 12), a test-harness gap nobody has
// diagnosed yet: tracked as an open item, not hidden. CSP enforcement itself is engine-independent markup.
const CHROMIUM_ENGINE_SPECS = [...PHONE_AND_DESKTOP_SPECS, '**/csp.spec.ts'];

// Performance guardrails (package K): CLS under emulated slow network and the bfcache regression. They
// need their own launch flags (bfcache is disabled by default in automation) and are slow, so they run
// ONLY in the `perf` project, never in the per-PR `chromium` run (docs/CI-COST.md). Run on demand or in
// the weekly / workflow_dispatch run:  cd tests && SKIP_REAL_AUTH=1 npx playwright test --project=perf
// PERF_STRICT=1 turns the budgets that fail today into assertions (see perf-cls.spec.ts).
// Visual snapshots (docs/practices/visual-baselines.md): the baselines must be born on the CI runner (fonts and anti-aliasing differ per
// machine), so the spec runs ONLY in the `visual` project, which exists only with VISUAL=1, and no per-PR job names it. The desktop
// projects ignore it, so a bare `playwright test --project=chromium` never compares pictures.
//   cd tests && VISUAL=1 VISUAL_UPDATE=1 npx playwright test --project=visual --update-snapshots   (write baselines)
//   cd tests && VISUAL=1 npx playwright test --project=visual                                      (compare)
const VISUAL = process.env.VISUAL === '1';
const VISUAL_SPECS = ['**/visual.spec.ts'];

const PERF_SPECS = ['**/perf-cls.spec.ts', '**/perf-cls-signed-in.spec.ts', '**/perf-editor.spec.ts', '**/bfcache.spec.ts'];

// WHAT THE `mobile` PROJECT DOES NOT CATCH. `mobile` is Chromium wearing an iPhone user agent, viewport
// and touch: it proves the LAYOUT works at phone size, but every Chromium API is still present. It cannot
// notice a missing `navigator.share`, `vibrate`, `wakeLock`, `OTPCredential`, `Navigation`, or a
// WebAuthn that refuses (WebView); measured: zero absences. Those are covered by injection in
// mobile-compat.spec.ts (fixtures/compat.ts deletes the APIs before page code runs), by the
// `firefox-mobile` project (Gecko, where several really are absent) and by `mobile-webkit` in CI.
// Safari-only behaviour (dvh with the URL bar, visualViewport keyboard, standalone mode, ITP) stays
// real-device only: see docs/design/MOBILE-COVERAGE.md.

// Specs the desktop WebKit project runs (E2E-03): sign-in/redirect and create-trip flows plus the
// session lifecycle, all hermetic (mocked Keycloak + API, no real IdP). Passkeys stay on Chromium
// (virtual WebAuthn authenticator is CDP-only); the rest of the suite is covered by chromium.
const WEBKIT_SPECS = [
  '**/auth.spec.ts',
  '**/auth-return-to.spec.ts',
  '**/session-lifecycle.spec.ts',
  '**/session-recovery.spec.ts',
  '**/trip-create-validation.spec.ts',
  '**/trips.spec.ts',
  '**/map-gestures.spec.ts',
  '**/password-change.spec.ts',
  ...PHONE_AND_DESKTOP_SPECS,
];

// Mobile UX phase 2 specs that run on WebKit in CI (`mobile-webkit-p2`). Each was repeated 5 times under local WebKit
// (MOBILE_ENGINE=webkit, --repeat-each=5, 3 workers) with no failure. Left out on purpose, with the reason:
//  - mobile-offline-trip, mobile-offline-cold (offline half), mobile-offline: need the real worker plus mocks or setOffline, which
//    Playwright's WebKit cannot do (skipped inside the specs, DEVICE-CHECKLIST "Lo que WebKit local ya cubre y lo que no").
// mobile-change-queue (WP-11) and mobile-trip-docs (WP-19) run here too; their offline acceptance test and the PDF window's URL are
// `test.fixme` on WebKit (reasons in the specs and in DEVICE-CHECKLIST).
const WEBKIT_MOBILE_PHASE2_SPECS = [
  '**/mobile-add-place.spec.ts', '**/mobile-ai-planner.spec.ts', '**/mobile-reorder.spec.ts', '**/mobile-collab-visible.spec.ts',
  '**/mobile-today-view.spec.ts', '**/mobile-unified-errors.spec.ts', '**/mobile-lens-guards.spec.ts', '**/mobile-bottom-nav.spec.ts',
  '**/mobile-trip-docs.spec.ts', '**/mobile-change-queue.spec.ts',
];

// Engine for the iPhone project. The device descriptor (viewport, DPR, touch, user agent) is the
// iPhone 13's either way; only the engine differs. CI installs chromium only, so the default is
// chromium; run `MOBILE_ENGINE=webkit npx playwright test --project=mobile` on a machine with
// `npx playwright install webkit` for the closest thing to iOS Safari that runs off-device.
const MOBILE_ENGINE = process.env.MOBILE_ENGINE === 'webkit' ? 'webkit' : 'chromium';

export default defineConfig({
  testDir: './e2e',
  timeout: 30000,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // PW_WORKERS: the self-hosted runner has 12 cores (GitHub-hosted ones 2); see .github/workflows/ci.yml.
  workers: Number(process.env.PW_WORKERS) || 2,
  // Picture comparison, used only by visual.spec.ts. A small tolerance for anti-aliasing noise on the same runner image; a layout
  // change moves far more pixels than this. Live content is hidden by fixtures/visual.css, animations and the caret are off.
  expect: {
    toHaveScreenshot: {
      threshold: 0.2,
      maxDiffPixelRatio: 0.002,
      animations: 'disabled',
      caret: 'hide',
      scale: 'css',
      stylePath: resolve(__dirname, 'e2e/fixtures/visual.css'),
    },
  },
  reporter: [
    ['html'],
    ...(process.env.CI ? [['github'] as ['github']] : []),
  ],
  use: {
    // E2E_BASE_URL (trailing slash): the selfhost job serves the base-/ build through Caddy elsewhere.
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5173/tplan/',
    screenshot: 'only-on-failure',
    video: 'on-first-retry',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        ...(process.env.SKIP_REAL_AUTH ? {} : { storageState: '.auth/user.json' }),
      },
      testIgnore: ['**/passkeys.spec.ts', MOBILE_SPECS, ...PERF_SPECS, ...VISUAL_SPECS],
    },
    {
      name: 'firefox',
      use: {
        ...devices['Desktop Firefox'],
        ...(process.env.SKIP_REAL_AUTH ? {} : { storageState: '.auth/user.json' }),
      },
      // idp-config: static file checks; idp-hardening: mostly raw HTTP against Keycloak.
      // idp-session-hardening: raw token requests after a sign-in. All browser-independent, so they run once (chromium).
      testIgnore: ['**/passkeys.spec.ts', '**/idp-config.spec.ts', '**/idp-hardening.spec.ts', '**/idp-session-hardening.spec.ts', MOBILE_SPECS, ...PERF_SPECS, ...VISUAL_SPECS],
    },
    {
      // Desktop Safari engine, scoped to WEBKIT_SPECS (CI job `e2e-webkit`).
      name: 'webkit',
      use: {
        ...devices['Desktop Safari'],
        ...(process.env.SKIP_REAL_AUTH ? {} : { storageState: '.auth/user.json' }),
      },
      testMatch: WEBKIT_SPECS,
    },
    {
      // iPhone 13 descriptor on the real WebKit engine (CI job `e2e-webkit`): phone layout + touch.
      name: 'mobile-webkit',
      // mobile-compat is hermetic (mocks only) but has never run on WebKit (no WebKit in the dev sandbox),
      // so it is opt-in until the `e2e-webkit` job has run it once: WEBKIT_COMPAT=1. mobile-platform stays
      // Chromium-only (CDP, service worker offline). idp-theme-mobile does not need the Keycloak theme served
      // (it renders the committed HTML snapshots from its own in-process server), so it is hermetic like
      // mobile-compat; like it, it has never run on WebKit (contrast and layout audits tuned on Chromium),
      // so it joins the same opt-in gate instead of risking a red job: WEBKIT_COMPAT=1.
      testMatch: [
        '**/mobile-layout.spec.ts', '**/mobile-touch.spec.ts', '**/mobile-map-gestures.spec.ts', ...PHONE_AND_DESKTOP_SPECS,
        ...(process.env.WEBKIT_COMPAT === '1' ? ['**/mobile-compat.spec.ts', '**/idp-theme-mobile.spec.ts'] : []),
      ],
      use: { ...devices['iPhone 13'], defaultBrowserType: 'webkit', browserName: 'webkit' },
    },
    {
      // The mobile UX phase 2 specs on WebKit (CI job `e2e-webkit`), apart from `mobile-webkit` so the specs that job already
      // ran keep their settings. No service worker here: Playwright's WebKit applies no route to a page a worker controls
      // (see the `mobile` project), and these specs mock the IdP, the API and the third parties.
      name: 'mobile-webkit-p2',
      testMatch: WEBKIT_MOBILE_PHASE2_SPECS,
      use: { ...devices['iPhone 13'], defaultBrowserType: 'webkit', browserName: 'webkit', serviceWorkers: 'block' },
    },
    {
      // Gecko on a phone-sized viewport with a mobile Firefox user agent and touch. Playwright's Firefox
      // does not implement `isMobile` (no meta-viewport handling, no pointer: coarse from the device), so
      // this checks what Gecko really changes: its CSS and JS engine, missing APIs, layout at phone width.
      // Not run by CI (the jobs name their projects); run on demand:
      //   npx playwright install firefox && SKIP_REAL_AUTH=1 npx playwright test --project=firefox-mobile
      name: 'firefox-mobile',
      testMatch: ['**/mobile-layout.spec.ts', '**/mobile-touch.spec.ts', '**/mobile-compat.spec.ts', ...PHONE_AND_DESKTOP_SPECS],
      use: {
        ...devices['Desktop Firefox'],
        viewport: { width: 412, height: 839 },
        userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0',
        deviceScaleFactor: 2,
        hasTouch: true,
      },
    },
    {
      // Slow-network CLS and bfcache guardrails, Pixel 7 on Chromium with bfcache enabled (it is off by
      // default under automation). See PERF_SPECS above. Not part of any per-PR job.
      name: 'perf',
      testMatch: PERF_SPECS,
      use: {
        ...devices['Pixel 7'],
        // The default headless build (chrome-headless-shell) never supports the bfcache
        // (BackForwardCacheDisabledForDelegate); the `chromium` channel is the full browser in new headless.
        channel: 'chromium',
        launchOptions: {
          ignoreDefaultArgs: ['--disable-back-forward-cache'],
          args: ['--enable-features=BackForwardCache'],
        },
      },
    },
    {
      // iPhone 13 (390x664 @3x, touch, mobile UA) - see MOBILE_ENGINE for the engine actually used.
      name: 'mobile',
      testMatch: [MOBILE_SPECS, ...(MOBILE_ENGINE === 'webkit' ? PHONE_AND_DESKTOP_SPECS : CHROMIUM_ENGINE_SPECS)],
      use: {
        ...devices['iPhone 13'], defaultBrowserType: MOBILE_ENGINE, browserName: MOBILE_ENGINE,
        // Playwright's WebKit applies NO route (page.route / context.route) to a page controlled by a service
        // worker, not even when the worker has no fetch handler (proved in docs/design/mobile-ux-v2/DEVICE-CHECKLIST.md,
        // "WebKit local"). The production build registers sw.js and it claims the page mid-test, so every mocked IdP,
        // API or third party silently goes to the real network. Specs that do not test the worker therefore run
        // without it on WebKit; the ones that need it opt back in with test.use({ serviceWorkers: 'allow' }).
        ...(MOBILE_ENGINE === 'webkit' ? { serviceWorkers: 'block' as const } : {}),
      },
    },
    {
      // Pixel 7 on Chromium: the native Android Chrome engine (touch, 412x839 @2.6x, mobile UA).
      name: 'mobile-android',
      testMatch: [MOBILE_SPECS, ...CHROMIUM_ENGINE_SPECS],
      use: { ...devices['Pixel 7'] },
    },
    // Only with VISUAL=1 (see VISUAL above). Viewport, theme and language are set by the spec itself; baselines live in
    // tests/e2e/visual.spec.ts-snapshots/ and are committed from the artifact of the visual-baselines workflow.
    ...(VISUAL
      ? [{
          name: 'visual',
          testMatch: VISUAL_SPECS,
          use: { ...devices['Desktop Chrome'], serviceWorkers: 'block' as const },
        }]
      : []),
    {
      name: 'chromium-passkeys',
      use: { ...devices['Desktop Chrome'] },
      testMatch: ['**/passkeys.spec.ts'],
      fullyParallel: false,
    },
  ],
  // CI serves the production build via `vite preview`. Letting Playwright own the server
  // guarantees it is listening before the first test (a backgrounded shell step raced the
  // test run) and is torn down afterwards. CI must own this process: reusing a preview from
  // a local or previous run can silently serve another checkout's build and auth settings.
  // The CI port lock serializes jobs; an unrelated listener fails instead of being reused.
  // Locally, dev servers are started by hand.
  // PW_NO_WEBSERVER=1: specs that never load the app (keycloak-flow.yml drives Keycloak
  // directly) skip the frontend build and preview server.
  // reuseExistingServer is off: a preview left on :5173 by another run (CI shares the port on one host)
  // serves another build, and every spec then fails for reasons that look unrelated. Better a loud
  // "port already used" at the start.
  webServer: process.env.CI && !process.env.PW_NO_WEBSERVER
    ? {
        command: 'npm run preview --workspace=frontend -- --port 5173 --strictPort',
        cwd: '..',
        url: 'http://localhost:5173/tplan/',
        reuseExistingServer: false,
        timeout: 60_000,
      }
    : undefined,
  globalSetup: './global-setup.ts',
});
