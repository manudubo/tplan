// axe-core accessibility gate (DEP-03). Usage: node scripts/a11y-axe.mjs [baseUrl]
// Requires a running preview server and `axe-core` + `playwright` resolvable
// (CI: `npm i --no-save axe-core`; root devDependency @playwright/test provides playwright).
import { createRequire } from 'module';
import { existsSync, readFileSync } from 'fs';

const require = createRequire(import.meta.url);
const { chromium } = require('@playwright/test');
const axeSource = readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

const base = process.argv[2] ?? 'http://localhost:4173/tplan/';
// Signed-out (settled) pages. What needs a session or an open dialog is covered by the Playwright specs
// with mocked sign-in that the same CI job runs (registration-ui-a11y, editor-a11y, idp-theme-render).
const pages = ['index.html', 'tokyo.html', 'kyoto.html', 'tokyo2.html', 'dashboard.html', 'profile.html', 'trip.html', 'trip.html?tripId=1', 'trip-edit.html', 'trip-edit.html?new=1', 'recover.html', 'recover.html?email=ana%40example.com'];
// A privacy page joins the scan as soon as it exists (PRIV-01), without touching this list again.
if (existsSync(new URL('../frontend/privacy.html', import.meta.url))) pages.push('privacy.html');
// Without Keycloak the auth-gated pages settle into their "can't reach sign-in" state after
// AUTH_INIT_TIMEOUT_MS (4 s, src/auth/keycloak.ts); audit that settled state, not the check.
const SETTLE_MS = Number(process.env.AXE_SETTLE_MS ?? 5000);
const FAIL_IMPACTS = new Set(['serious', 'critical']);

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
let failures = 0;
for (const scheme of ['light', 'dark']) {
  const context = await browser.newContext({ colorScheme: scheme });
  const page = await context.newPage();
  for (const name of pages) {
    await page.goto(base + name, { waitUntil: 'load' });
    if (/^(dashboard|profile|trip|trip-edit)\.html/.test(name)) {
      // Only the auth-gated pages wait for the check to time out.
      await page.waitForTimeout(SETTLE_MS);
      await page.waitForFunction(() => document.getAnimations().length === 0, null, { timeout: 3000 }).catch(() => {});
    } else {
      // The rest settle when the network is quiet and no fade/transition is running: scanning at a fixed 500 ms
      // caught widgets and cards mid-animation (half-transparent text) and failed color-contrast at random.
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
      await page.waitForFunction(() => document.getAnimations().length === 0, null, { timeout: 4000 }).catch(() => {});
      await page.waitForTimeout(500);
    }
    await page.evaluate(axeSource);
    const violations = await page.evaluate(async () => {
      // eslint-disable-next-line no-undef
      const res = await axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa'] } });
      return res.violations.map((v) => ({
        id: v.id,
        impact: v.impact,
        nodes: v.nodes.length,
        // Where it is, so a failure in CI can be read without reproducing it (url = the document that was scanned).
        where: v.nodes.slice(0, 3).map((n) => n.target.join(' ') + ' | ' + String(n.any?.[0]?.message ?? n.failureSummary ?? '').slice(0, 160)),
        url: location.href,
      }));
    });
    const blocking = violations.filter((v) => FAIL_IMPACTS.has(v.impact));
    console.log(`${scheme} ${name}: ${violations.length} violations, ${blocking.length} blocking`, JSON.stringify(violations));
    failures += blocking.length;
  }
  await context.close();
}
await browser.close();
if (failures > 0) {
  console.error(`axe: ${failures} serious/critical violation group(s)`);
  process.exit(1);
}
