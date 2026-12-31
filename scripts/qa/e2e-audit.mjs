#!/usr/bin/env node
/**
 * Deterministic multi-resolution E2E & UX/UI telemetry crawler for TravelMap.
 * Runs with 0 LLM tokens; produces screenshots + compact telemetry JSON
 * consumed by scripts/qa/gemini-analyze.mjs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { credentialsAllowedOn } from './targets.mjs';

const require = createRequire(import.meta.url);
let chromium;
for (const candidate of [
  '@playwright/test',
  path.resolve(process.cwd(), 'node_modules/@playwright/test'),
  path.resolve(process.cwd(), 'tests/node_modules/@playwright/test'),
]) {
  try {
    ({ chromium } = require(candidate));
    if (chromium) break;
  } catch {
    // try next
  }
}
if (!chromium) {
  throw new Error('Could not locate @playwright/test in root or tests/node_modules.');
}

const BASE_URL = (process.env.QA_BASE_URL || 'https://manudubo.github.io/tplan/').replace(/\/?$/, '/');
const RUN_DATE = process.env.QA_RUN_DATE || new Date().toISOString().slice(0, 10);
const OUT_DIR = path.resolve(process.env.QA_OUT_DIR || path.join('qa-artifacts', RUN_DATE));
const SCREENSHOTS_DIR = path.join(OUT_DIR, 'screenshots');
const QA_USERNAME = process.env.QA_USERNAME || '';
const QA_PASSWORD = process.env.QA_PASSWORD || '';
// AI-02: the IdP origin the QA credentials may be typed on (https only). Unset = no authenticated audit.
const QA_IDP_ORIGIN = process.env.QA_IDP_ORIGIN || '';

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900, isMobile: false, hasTouch: false },
  { name: 'tablet', width: 768, height: 1024, isMobile: true, hasTouch: true },
  { name: 'mobile', width: 390, height: 844, isMobile: true, hasTouch: true },
];

const PUBLIC_ROUTES = [
  { id: 'landing', path: '', label: 'Landing & Demo' },
  { id: 'tokyo', path: 'tokyo.html', label: 'City Detail & Leaflet Map' },
  { id: 'dashboard', path: 'dashboard.html', label: 'Dashboard (Public/Unauth)' },
];

fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });

function clipList(arr, max = 15) {
  return arr.length > max ? [...arr.slice(0, max), `... (+${arr.length - max} more)`] : arr;
}

async function collectDomAudit(page, viewportName) {
  return page.evaluate((vp) => {
    const docEl = document.documentElement;
    const horizontalOverflowPx = Math.max(0, docEl.scrollWidth - window.innerWidth);

    const brokenImages = Array.from(document.querySelectorAll('img'))
      .filter((img) => img.complete && img.naturalWidth === 0)
      .map((img) => img.getAttribute('src') || '(no src)');

    const imgsMissingAlt = Array.from(document.querySelectorAll('img'))
      .filter((img) => !img.hasAttribute('alt'))
      .map((img) => img.getAttribute('src') || '(no src)');

    const buttonsMissingLabel = Array.from(document.querySelectorAll('button, a[role="button"]'))
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const text = (el.textContent || '').trim();
        const aria = el.getAttribute('aria-label') || el.getAttribute('title') || '';
        return !text && !aria;
      })
      .map((el) => el.outerHTML.slice(0, 120));

    const smallTouchTargets = [];
    if (vp === 'mobile' || vp === 'tablet') {
      for (const el of document.querySelectorAll('a, button, input, select, [role="button"]')) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        if (rect.top < 0 || rect.top > window.innerHeight) continue;
        if (rect.width < 36 || rect.height < 36) {
          smallTouchTargets.push({
            tag: el.tagName.toLowerCase(),
            text: (el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 40),
            w: Math.round(rect.width),
            h: Math.round(rect.height),
          });
        }
      }
    }

    const nav = performance.getEntriesByType('navigation')[0];
    const perf = nav
      ? {
          ttfbMs: Math.round(nav.responseStart - nav.requestStart),
          domContentLoadedMs: Math.round(nav.domContentLoadedEventEnd),
          loadMs: Math.round(nav.loadEventEnd),
        }
      : null;

    return {
      title: document.title,
      theme: docEl.getAttribute('data-theme') || 'auto',
      horizontalOverflowPx,
      brokenImages: brokenImages.slice(0, 10),
      imgsMissingAltCount: imgsMissingAlt.length,
      buttonsMissingLabelCount: buttonsMissingLabel.length,
      smallTouchTargetsCount: smallTouchTargets.length,
      smallTouchTargetsSample: smallTouchTargets.slice(0, 8),
      perf,
    };
  }, viewportName);
}

async function checkFeatureInteractions(page, routeId, viewportName) {
  const checks = {};

  if (routeId === 'landing') {
    const countdownVisible = await page.locator('#demo-countdown').isVisible().catch(() => false);
    const cdDays = await page.locator('#cd-days').textContent().catch(() => null);
    const cityChipsCount = await page.locator('.city-chip').count().catch(() => 0);
    checks.countdown = { visible: countdownVisible, daysText: cdDays?.trim() || null };
    checks.cityChipsCount = cityChipsCount;

    // SearchBar check (custom element with shadow DOM or light DOM)
    const searchInput = page.locator('search-bar input, .search-input').first();
    if ((await searchInput.count()) > 0) {
      await searchInput.click({ force: true }).catch(() => {});
      await searchInput.fill('Tokyo').catch(() => {});
      await page.waitForTimeout(400);
      const resultsCount = await page.locator('search-bar .search-result, .search-result').count().catch(() => 0);
      checks.globalSearch = { testedQuery: 'Tokyo', resultsCount };
      await searchInput.fill('').catch(() => {});
    } else {
      checks.globalSearch = { testedQuery: 'Tokyo', foundInput: false };
    }

    // Dark mode toggle check on desktop
    if (viewportName === 'desktop') {
      const themeToggle = page
        .locator('[data-action="toggle-theme"], .theme-toggle, #theme-toggle, [aria-label*="tema" i], [aria-label*="theme" i], [aria-label*="dark" i]')
        .first();
      if ((await themeToggle.count()) > 0) {
        const before = await page.locator('html').getAttribute('data-theme');
        await themeToggle.click().catch(() => {});
        await page.waitForTimeout(350);
        const after = await page.locator('html').getAttribute('data-theme');
        checks.darkModeToggle = { found: true, before, after, changed: before !== after };
      } else {
        checks.darkModeToggle = { found: false };
      }
    }
  }

  if (routeId === 'tokyo') {
    await page.waitForTimeout(1500);
    const mapBox = await page.locator('.leaflet-container').first().boundingBox().catch(() => null);
    const loadedTiles = await page
      .locator('.leaflet-tile-loaded')
      .count()
      .catch(() => 0);
    const markers = await page
      .locator('.leaflet-marker-icon, .leaflet-interactive')
      .count()
      .catch(() => 0);
    checks.leafletMap = {
      visible: !!mapBox && mapBox.width > 100 && mapBox.height > 100,
      width: mapBox ? Math.round(mapBox.width) : 0,
      height: mapBox ? Math.round(mapBox.height) : 0,
      loadedTiles,
      markers,
    };
  }

  if (routeId === 'dashboard') {
    await page.waitForTimeout(1000);
    const loginPromptVisible = await page.locator('#dashboard-login-prompt').isVisible().catch(() => false);
    const tripCards = await page.locator('.trip-card, [data-trip-id]').count().catch(() => 0);
    checks.dashboard = { loginPromptVisible, tripCards };
  }

  return checks;
}

async function auditPage({ context, viewport, route, screenshotsToKeep, tagPrefix = '' }) {
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text().slice(0, 200));
    }
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message.slice(0, 200));
  });
  page.on('response', (res) => {
    if (res.status() >= 400) {
      failedRequests.push(`${res.status()} ${res.url().slice(0, 120)}`);
    }
  });
  page.on('requestfailed', (req) => {
    failedRequests.push(`FAILED ${req.failure()?.errorText || 'unknown'} ${req.url().slice(0, 120)}`);
  });

  const targetUrl = new URL(route.path, BASE_URL).toString();
  try {
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(700);

    const domAudit = await collectDomAudit(page, viewport.name);
    const featureChecks = await checkFeatureInteractions(page, route.id, viewport.name);

    const key = `${tagPrefix}${viewport.name}-${route.id}`;
    if (screenshotsToKeep.has(key)) {
      const fileName = `${key}.png`;
      await page.screenshot({ path: path.join(SCREENSHOTS_DIR, fileName), fullPage: false }).catch(() => {});
    }

    // Also capture dark mode screenshot on desktop landing if toggled
    if (key === 'desktop-landing' && featureChecks.darkModeToggle?.changed) {
      await page
        .screenshot({ path: path.join(SCREENSHOTS_DIR, 'desktop-landing-dark.png'), fullPage: false })
        .catch(() => {});
    }

    return {
      viewport: viewport.name,
      resolution: `${viewport.width}x${viewport.height}`,
      routeId: route.id,
      url: targetUrl,
      domAudit,
      featureChecks,
      consoleErrors: clipList(consoleErrors, 10),
      pageErrors: clipList(pageErrors, 10),
      failedRequests: clipList(failedRequests, 10),
    };
  } catch (err) {
    return {
      viewport: viewport.name,
      resolution: `${viewport.width}x${viewport.height}`,
      routeId: route.id,
      url: targetUrl,
      navigationError: err.message.slice(0, 250),
      consoleErrors: clipList(consoleErrors, 10),
      pageErrors: clipList(pageErrors, 10),
      failedRequests: clipList(failedRequests, 10),
    };
  } finally {
    await page.close().catch(() => {});
  }
}

/**
 * The realm's browser flow asks for the address first and the password on the next page (terraform/keycloak/flows.tf:
 * auth-username-form, then auth-password-form; issue #208). A passkey-first account gets a choice page in between,
 * left with "Try another way". Same steps as signInWithPassword in tests/e2e/fixtures/realStackApp.ts. The password is
 * typed only on the expected IdP host (AI-02), checked again on the password page.
 */
export async function signInIdentityFirst(page, username, password, { idpOrigin = QA_IDP_ORIGIN, timeout = 15000 } = {}) {
  const refuseOffIdp = (what) => {
    if (!credentialsAllowedOn(page.url(), idpOrigin)) {
      throw new Error(`${what} form on unexpected host ${new URL(page.url()).host}; refusing to type the QA ${what.toLowerCase()}`);
    }
  };
  const userField = page.locator('#username, input[name="username"]').first();
  await userField.waitFor({ timeout });
  refuseOffIdp('Username');
  await userField.fill(username);
  await Promise.all([
    page.waitForLoadState('domcontentloaded'),
    page.locator('#kc-login, button[type="submit"], input[type="submit"]').first().click(),
  ]);
  const passwordField = page.locator('#password, input[name="password"]').first();
  const tryAnother = page.locator('#try-another-way').first();
  await passwordField.or(tryAnother).first().waitFor({ timeout });
  if (await tryAnother.isVisible()) {
    await tryAnother.click();
    const option = page.locator('#kc-select-credential-form button', { hasText: /password|contraseña/i }).filter({ hasNotText: /passkey|clave de acceso/i });
    await option.first().click();
    await passwordField.waitFor({ timeout });
  }
  // The second step is another page: check its host again before the password.
  refuseOffIdp('Password');
  await passwordField.fill(password);
  await page.locator('#kc-login, button[type="submit"], input[type="submit"]').first().click();
}

async function runAuthenticatedAudit(browser, screenshotsToKeep) {
  if (!QA_USERNAME || !QA_PASSWORD) {
    return { enabled: false, reason: 'QA_USERNAME / QA_PASSWORD not configured' };
  }
  if (!QA_IDP_ORIGIN) {
    return { enabled: false, reason: 'QA_IDP_ORIGIN not configured: refusing to type the QA credentials anywhere' };
  }

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const authErrors = [];
  page.on('pageerror', (e) => authErrors.push(e.message.slice(0, 200)));

  try {
    await page.goto(new URL('dashboard.html', BASE_URL).toString(), {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });
    await page.waitForTimeout(1200);

    const loginBtn = page.locator('#auth-login-prompt-btn, [data-action="login"], button:has-text("Iniciar sesión")').first();
    if ((await loginBtn.count()) === 0) {
      return { enabled: true, success: false, reason: 'Login button not found on dashboard.html' };
    }

    await loginBtn.click();
    await page.waitForSelector('#username, input[name="username"]', { timeout: 15000 });
    // AI-02: type the credentials only on the expected IdP host, never on a form some redirect led to.
    if (!credentialsAllowedOn(page.url(), QA_IDP_ORIGIN)) {
      return { enabled: true, success: false, reason: `Login form on unexpected host ${new URL(page.url()).host}; refusing to type credentials` };
    }
    await signInIdentityFirst(page, QA_USERNAME, QA_PASSWORD);

    // Back in the app, or stopped at a step of the realm the audit does not take for the account: a new account is asked
    // to create a passkey (Keycloak's webauthn-register required action, checked against the local stack). The audit
    // never creates a credential, so it says so instead of waiting for a return that never comes.
    const landed = await Promise.race([
      page.waitForURL((url) => url.toString().startsWith(BASE_URL), { timeout: 20000 }).then(() => 'app'),
      page.locator('#registerWebAuthn, #kc-webauthn-settings-form').first().waitFor({ timeout: 20000 }).then(() => 'passkey-setup'),
    ]).catch(() => 'timeout');
    if (landed === 'passkey-setup') {
      return { enabled: true, success: false, reason: 'The QA account is asked to create a passkey (required action): set the account up once by hand; the audit creates no credential' };
    }
    if (landed !== 'app') {
      return { enabled: true, success: false, reason: `No return to ${new URL(BASE_URL).host} after the password step` };
    }
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(1000);

    const authResults = [];
    for (const vp of [VIEWPORTS[0], VIEWPORTS[2]]) {
      const vpCtx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        isMobile: vp.isMobile,
        hasTouch: vp.hasTouch,
        storageState: await context.storageState(),
      });
      for (const route of [
        { id: 'auth-dashboard', path: 'dashboard.html', label: 'Authenticated Dashboard' },
        { id: 'auth-profile', path: 'profile.html', label: 'Authenticated Profile' },
      ]) {
        const res = await auditPage({
          context: vpCtx,
          viewport: vp,
          route,
          screenshotsToKeep,
        });
        authResults.push(res);
      }
      await vpCtx.close();
    }

    await context.close();
    return { enabled: true, success: true, authErrors, results: authResults };
  } catch (err) {
    await page.screenshot({ path: path.join(SCREENSHOTS_DIR, 'auth-error.png') }).catch(() => {});
    await context.close();
    return { enabled: true, success: false, reason: err.message.slice(0, 250), authErrors };
  }
}

async function main() {
  const startedAt = new Date().toISOString();
  const browser = await chromium.launch({ headless: true });

  // Curated high-signal screenshots to keep Gemini multimodal payload compact & low-token
  const screenshotsToKeep = new Set([
    'desktop-landing',
    'mobile-landing',
    'desktop-tokyo',
    'mobile-tokyo',
    'tablet-dashboard',
    'desktop-auth-dashboard',
    'mobile-auth-dashboard',
    'desktop-auth-profile',
  ]);

  const publicResults = [];
  for (const vp of VIEWPORTS) {
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      isMobile: vp.isMobile,
      hasTouch: vp.hasTouch,
    });
    for (const route of PUBLIC_ROUTES) {
      const res = await auditPage({ context, viewport: vp, route, screenshotsToKeep });
      publicResults.push(res);
    }
    await context.close();
  }

  const authenticatedAudit = await runAuthenticatedAudit(browser, screenshotsToKeep);
  await browser.close();

  const capturedScreenshots = fs
    .readdirSync(SCREENSHOTS_DIR)
    .filter((f) => f.endsWith('.png'))
    .sort();

  const telemetry = {
    runDate: RUN_DATE,
    startedAt,
    finishedAt: new Date().toISOString(),
    baseUrl: BASE_URL,
    viewportsTested: VIEWPORTS.map((v) => `${v.name} (${v.width}x${v.height})`),
    publicResults,
    authenticatedAudit,
    capturedScreenshots,
  };

  const telemetryPath = path.join(OUT_DIR, 'audit-telemetry.json');
  fs.writeFileSync(telemetryPath, JSON.stringify(telemetry, null, 2));
  console.log(`QA audit complete. Telemetry: ${telemetryPath}`);
  console.log(`Screenshots (${capturedScreenshots.length}): ${capturedScreenshots.join(', ')}`);
}

// Run as a script (the workflow); imported (a test, a local check of signInIdentityFirst) it only exports.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('Fatal error in e2e-audit.mjs:', err);
    process.exit(1);
  });
}
