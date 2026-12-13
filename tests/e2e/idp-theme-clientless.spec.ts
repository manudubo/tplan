import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { clearRequiredActions, createUser, deleteUser } from './fixtures/kc-admin';

/**
 * Keycloak pages that have NO client (login-actions/restart, the logout pages, an unknown client) on
 * the LIVE Keycloak: none of them is a dead end. Real event sequence behind it (owner report):
 *
 *   signed-in user clicks "Sign up" -> GET .../protocol/openid-connect/registrations -> 400 ->
 *   .../login-actions/restart?skip_logout=false
 *     live SSO session  -> RESTART_AUTHENTICATION_ERROR already_logged_in -> "You are already logged in." (no button)
 *     no session        -> RESTART_AUTHENTICATION_ERROR cookie_not_found   -> "This link has expired" (no button)
 *
 * With no client, `client.baseUrl` is empty: the theme falls back to theme.properties jpAppUrl, which is
 * generated from config/deploy-defaults.json. Needs Keycloak with the japan-trip realm and the admin
 * client (KC_ADMIN_CLIENT_ID / KC_ADMIN_CLIENT_SECRET), like idp-registration.spec.ts:
 *
 *   KEYCLOAK_URL=http://localhost:8080/auth SKIP_REAL_AUTH=1 npx playwright test idp-theme-clientless --project=chromium
 */
const KEYCLOAK_URL = process.env['KEYCLOAK_URL'] ?? 'http://localhost:8080';
const ROOT = path.resolve(__dirname, '../..');
const DEFAULTS = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/deploy-defaults.json'), 'utf8')) as { pagesOrigin: string; appBasePath: string };
const APP_URL = `${DEFAULTS.pagesOrigin.replace(/\/+$/, '')}/${DEFAULTS.appBasePath.replace(/^\/+/, '')}`;
const APP_ORIGIN = new URL(APP_URL).origin;
const REDIRECT = 'http://localhost:5173/tplan/dashboard.html';
const AUTH =
  `${KEYCLOAK_URL}/realms/japan-trip/protocol/openid-connect/auth?client_id=japan-trip-frontend` +
  `&redirect_uri=${encodeURIComponent(REDIRECT)}&response_type=code&scope=openid&ui_locales=en` +
  '&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256';
const REGISTRATIONS = AUTH.replace('/auth?', '/registrations?');
const RESTART = `${KEYCLOAK_URL}/realms/japan-trip/login-actions/restart?skip_logout=false`;

const password = () => `Aa1!${crypto.randomBytes(12).toString('base64url')}`;
const email = (label: string) => `clientless-${label}-${crypto.randomBytes(3).toString('hex')}@example.test`;

/** The app and its redirect target are not served here: fulfil them so a navigation to either completes. */
async function fakeApp(context: BrowserContext) {
  await context.route('http://localhost:5173/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p id="app">app</p>' }));
  await context.route(`${APP_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p id="app">app</p>' }));
}

async function signIn(page: Page, user: string, pw: string) {
  await page.goto(AUTH);
  await page.locator('#username').fill(user);
  await page.locator('#kc-login').click();
  await page.locator('#password').fill(pw);
  await Promise.all([page.waitForRequest((r) => r.url().startsWith(REDIRECT) && r.url().includes('code=')), page.locator('#kc-login').click()]);
  await page.waitForLoadState('load');
}

/** Every link to the app on the current page (main and footer). */
const appLinks = (page: Page) => page.locator('main a[href], footer a[href]').evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).getAttribute('href')));

test.describe('pages without a client are never a dead end (live Keycloak)', () => {
  test.use({ storageState: { cookies: [], origins: [] }, locale: 'en-US' });

  test.beforeEach(async ({ request }) => {
    const response = await request.get(`${KEYCLOAK_URL}/realms/japan-trip`, { timeout: 5000 }).catch(() => null);
    test.fixme(!response?.ok(), 'requires Keycloak with the japan-trip realm (scripts/ci/keycloak-flow.sh); not started in CI by default');
    test.fixme(!process.env['KC_ADMIN_CLIENT_ID'], 'needs the admin client (KC_ADMIN_CLIENT_ID / KC_ADMIN_CLIENT_SECRET) to create throwaway users');
  });

  const users: string[] = [];
  const makeUser = async (label: string) => {
    const user = email(label);
    const pw = password();
    users.push(user);
    await createUser(user, pw);
    await clearRequiredActions(user); // the realm's default "create a passkey" step would come first
    return { user, pw };
  };
  test.afterEach(async () => {
    for (const user of users.splice(0)) await deleteUser(user);
  });

  test('signed in, then login-actions/restart: friendly page, Continue goes to the app, Sign out ends the session and another person can sign in', async ({ page, context }) => {
    await fakeApp(context);
    const a = await makeUser('a');
    const b = await makeUser('b');
    await signIn(page, a.user, a.pw);

    // what the app's "Sign up" landed on: Keycloak answers 400 with its info page
    const response = await page.goto(RESTART);
    expect(response!.status()).toBe(400);
    await expect(page.locator('h1')).toHaveText("You're already signed in");
    await expect(page.locator('main')).not.toContainText('You are already logged in');
    await expect(page.locator('#jp-already-continue')).toHaveText(/^Continue to (Japan Trip|TPlan)$/);
    await expect(page.locator('#jp-already-continue')).toHaveAttribute('href', APP_URL);
    await expect(page.locator('#jp-already-signout')).toHaveText('Sign out');
    for (const id of ['#jp-already-continue', '#jp-already-signout']) expect((await page.locator(id).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await appLinks(page)).toEqual([APP_URL, expect.stringContaining('/protocol/openid-connect/logout')]);

    // Continue: the app
    await page.locator('#jp-already-continue').click();
    await page.waitForURL(`${APP_URL}**`);

    // Sign out: Keycloak asks once, then the session is gone and the page leads back to the app
    await page.goto(RESTART);
    await page.locator('#jp-already-signout').click();
    await expect(page.locator('h1')).toHaveText('Logging out');
    await expect(page.locator('a.jp-idp-exit')).toHaveAttribute('href', APP_URL); // the logout page is client-less too
    await page.locator('#kc-logout').click();
    await expect(page.locator('h1')).toHaveText('You are logged out');
    await expect(page.locator('a.jp-idp-exit')).toHaveAttribute('href', APP_URL);
    expect((await context.cookies()).map((c) => c.name)).not.toContain('KEYCLOAK_IDENTITY');

    // a usable sign-in page, and a different identity gets in
    await signIn(page, b.user, b.pw);
    expect(page.url()).toContain(REDIRECT);
  });

  test('login-actions/restart without a sign-in session: "This link has expired" with a button to the app (not a dead end, not a loop)', async ({ page, context }) => {
    await fakeApp(context);
    const response = await page.goto(RESTART);
    expect(response!.status()).toBe(400);
    await expect(page.locator('h1')).toHaveText('This link has expired');
    await expect(page.locator('#jp-error-action')).toHaveText(/^Back to (Japan Trip|TPlan)$/);
    await expect(page.locator('#jp-error-action')).toHaveAttribute('href', APP_URL);
    await expect(page.locator('main a[href*="login-actions/restart"]')).toHaveCount(0); // "Start again" would show this page again
    await page.locator('#jp-error-action').click();
    await page.waitForURL(`${APP_URL}**`);
  });

  test('GET /registrations with a live session, as the app\'s Sign up does: the person is never left on a page without a button', async ({ page, context }) => {
    await fakeApp(context);
    const a = await makeUser('reg');
    await signIn(page, a.user, a.pw);
    await page.goto(REGISTRATIONS);
    // Keycloak 26.6.1 serves the sign-up form here (a client page: its own Base URL); either way the page has a way on
    await expect(page.locator('main.jp-card')).toBeVisible();
    expect((await appLinks(page)).length).toBeGreaterThan(0);
    // ...and the stale tab that follows (restart with the session gone) is the expired page with a button
    await page.goto(RESTART);
    await expect(page.locator('#jp-error-action, #jp-already-continue')).toHaveAttribute('href', APP_URL);
  });

  test('matrix: every client-less page has a way back to the app', async ({ page, context }) => {
    await fakeApp(context);
    const a = await makeUser('matrix');
    const pages: Record<string, () => Promise<void>> = {
      'restart, no session': async () => void (await page.goto(RESTART)),
      'unknown client': async () => void (await page.goto(AUTH.replace('japan-trip-frontend', 'no-such-client'))),
      'logout confirmation': async () => void (await page.goto(`${KEYCLOAK_URL}/realms/japan-trip/protocol/openid-connect/logout`)),
      'restart, live session': async () => {
        await signIn(page, a.user, a.pw);
        await page.goto(RESTART);
      },
      'logged out': async () => {
        await page.goto(`${KEYCLOAK_URL}/realms/japan-trip/protocol/openid-connect/logout`);
        await page.locator('#kc-logout').click();
        await expect(page.locator('h1')).toHaveText('You are logged out');
      },
    };
    for (const [name, reach] of Object.entries(pages)) {
      await reach();
      await expect(page.locator('main.jp-card'), name).toBeVisible();
      const links = await appLinks(page);
      expect(links, `${name}: a link to the app`).toContain(APP_URL);
      expect(links.join(' '), `${name}: no development address`).not.toMatch(/localhost|127\.0\.0\.1/);
    }
  });
});
