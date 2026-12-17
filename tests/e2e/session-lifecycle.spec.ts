import { test, expect, type BrowserContext, type Page, type Request } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockTrip } from './fixtures/mockTrip';
import { mockSessionIdp, type SessionIdp } from './fixtures/mockSessionIdp';
import { signInControl } from './fixtures/sessionControls';

/**
 * @qa-noauth: session lifecycle (docs/design/SESSION-MANAGEMENT.md) against a stateful fake
 * Keycloak (fixtures/mockSessionIdp.ts): a session that ends mid-use, sign-out and sign-in in
 * another tab, Sign up for a browser that may already hold an SSO session, and the
 * "can't reach the sign-in service" explanation.
 *
 *   VITE_API_URL=http://localhost:8787/api VITE_KEYCLOAK_URL=http://localhost:8080 \
 *   VITE_KEYCLOAK_REALM=japan-trip VITE_KEYCLOAK_CLIENT_ID=japan-trip-frontend npm run build
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test session-lifecycle --project=chromium
 *
 * The same flows run against a real Keycloak 26.6.1 in the manual live check recorded in the
 * design doc (this spec cannot: it fakes the identity provider).
 *
 * WebKit: Playwright's WebKit (2287) stops routing requests to a fulfilled origin once the page
 * has made a TOP-LEVEL round trip through it (authorize page -> redirect back to the app): the
 * app's token POST is sent but no route handler runs and the connection is refused (page- and
 * context-level routes alike; Chromium is fine). The tests with such a round trip (sign in/up
 * with a live session, sign-in in another tab) pass `webkitNeedsServer`, which on WebKit serves
 * the same fake (same answers, fixtures/mockSessionIdp.ts) from a real HTTP server on
 * localhost:8080, the origin the build bakes in. Tests that hold it queue for the port; a port
 * taken by something else (a local Keycloak) fails with a message saying so. Chromium keeps routes.
 * docs/design/TEST-FIDELITY.md.
 */

const REGISTERED = ['dashboard.html', 'profile.html', 'index.html', 'trip.html', 'trip-edit.html'].map((p) => `/tplan/${p}`);
const HINT_KEY = 'travelmap.auth.hint';

const isAuthorizeNavigation = (r: Request) =>
  r.isNavigationRequest() && r.frame() === r.frame().page().mainFrame() && r.url().includes('/protocol/openid-connect/auth');

// The fake user's id (mockSessionIdp): a returning user already has the per-device passkey
// campaign cookie, so the dashboard does not send them to Keycloak's passkey enrolment.
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
});

async function prepare(page: Page): Promise<void> {
  await mockApi(page, { trips: [] });
}

/** Both tabs share one context, hence one fake SSO session and one localStorage. */
async function twoTabs(context: BrowserContext): Promise<[Page, Page]> {
  const a = await context.newPage();
  const b = await context.newPage();
  await prepare(a);
  await prepare(b);
  return [a, b];
}

test.describe('@qa-noauth a session that ends while the page is open', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('refresh refused: a clear notice with Sign in, the page stays, no redirect and no loop', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true, tokenLifetimeS: 3 });
    await prepare(page);
    await page.goto('dashboard.html');
    await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
    await expect(page.locator('#session-ended-notice')).toHaveCount(0);

    idp.alive = false; // idle/max timeout, logout elsewhere, admin action...
    const notice = page.locator('#session-ended-notice');
    await expect(notice).toBeVisible({ timeout: 20_000 });
    await expect(notice).toContainText('Your session ended. Sign in to continue.');
    await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign in' })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/tplan/dashboard.html'); // not redirected

    // 44 px target, and nothing starts a login by itself
    const signIn = notice.getByRole('button', { name: 'Sign in' });
    expect((await signIn.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(idp.navigations).toEqual([]);
  });

  test('on a 320 px phone the notice fits and its buttons are 44 px targets', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true, tokenLifetimeS: 3 });
    await page.setViewportSize({ width: 320, height: 640 });
    await prepare(page);
    await page.goto('dashboard.html');
    await expect(page.locator('travel-nav')).toBeAttached();
    await expect(page.locator('#new-trip-btn')).toBeVisible();
    idp.alive = false;
    const notice = page.locator('#session-ended-notice');
    await expect(notice).toBeVisible({ timeout: 20_000 });
    for (const button of await notice.getByRole('button').all()) {
      const box = (await button.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
    }
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(0);
  });

  test('Sign in from the notice returns to the page and query the user was on (return-to)', async ({ page, context }) => {
    const trip = { ...mockTrip, id: 42 };
    const idp = await mockSessionIdp(context, { alive: true, tokenLifetimeS: 3 });
    await mockApi(page, { trip, trips: [trip] });
    await page.goto('trip-edit.html?tripId=42');
    await expect(page.locator('#te-workspace')).toBeVisible();
    // The editor shell paints before sign-in has been confirmed (in-document handoff). End the session only once the page
    // knows it is signed in; earlier, the page's own first sign-in check meets the dead session and boots as a guest, with
    // no "session ended" to show (always the case on WebKit, where the check is slower than the first paint).
    await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();

    idp.alive = false;
    const notice = page.locator('#session-ended-notice');
    await expect(notice).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('#te-workspace')).toBeVisible(); // unsaved work is not torn down

    const authorize = page.waitForRequest(isAuthorizeNavigation);
    await notice.getByRole('button', { name: 'Sign in' }).click();
    const authorizeUrl = new URL((await authorize).url());
    const redirectUri = new URL(authorizeUrl.searchParams.get('redirect_uri')!);
    expect(redirectUri.search).toBe('');
    expect(REGISTERED).toContain(redirectUri.pathname);
    await expect(page.locator('#mock-kc')).toBeVisible();

    await idp.completeLogin(page, authorizeUrl);
    await expect(page).toHaveURL(/\/tplan\/trip-edit\.html\?tripId=42(#.*)?$/);
    await expect(page.locator('#te-workspace')).toBeVisible();
    await expect(page.locator('#session-ended-notice')).toHaveCount(0);
  });

  test('Keycloak unreachable when the token expires: the session is kept, no notice', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true, tokenLifetimeS: 3 });
    await prepare(page);
    await page.goto('dashboard.html');
    await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
    const refreshFailed = page.waitForEvent('requestfailed', (r) => r.url().includes('/openid-connect/token'));
    idp.down = true;
    // The refresh is attempted when the token runs out, fails on the network, and is retried
    // later: the user stays signed in.
    await refreshFailed;
    await expect(page.locator('#session-ended-notice')).toHaveCount(0);
    await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
  });
});

test.describe('@qa-noauth signing out forgets the per-account browser state (SESS-AUDIT-09)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test('the account keys in localStorage are gone after the redirect lands; the theme and the once-per-device nudge cookie stay', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true, webkitNeedsServer: true });
    await prepare(page);
    await page.goto('dashboard.html');
    await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();

    const keys = [
      'travelmap.passkeyCampaign.session-user-1',
      'travelmap.passkeyCampaign.passwordBackup.session-user-1',
      'travelmap.emailVerified.session-user-1',
      'travelmap.cooldown.email-verify.session-user-1',
    ];
    await page.evaluate((ks) => {
      for (const k of ks) localStorage.setItem(k, '1');
      localStorage.setItem('theme', 'dark');
    }, keys);

    await page.locator('travel-nav').getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/\/tplan\/index\.html/);
    expect(idp.alive).toBe(false);

    const left = await page.evaluate((ks) => ks.filter((k) => localStorage.getItem(k) !== null), keys);
    expect(left, 'account keys left in localStorage').toEqual([]);
    expect(await page.evaluate(() => localStorage.getItem('theme'))).toBe('dark');
    // Kept on purpose (src/auth/clientState.ts): removing it would repeat the passkey nudge at every sign-in.
    expect((await context.cookies()).map((c) => c.name)).toContain('pnk_session-user-1');
  });
});

for (const transport of ['BroadcastChannel', 'localStorage'] as const) {
  test.describe(`@qa-noauth sign-out and sign-in in another tab (${transport})`, () => {
    test.use({ storageState: { cookies: [], origins: [] } });

    test.beforeEach(async ({ context }) => {
      if (transport === 'localStorage') {
        // Older Safari: no BroadcastChannel, the storage event carries the signal.
        await context.addInitScript(() => { delete (window as { BroadcastChannel?: unknown }).BroadcastChannel; });
      }
    });

    test('signing out in tab A takes tab B out of the signed-in state', async ({ context }) => {
      const idp = await mockSessionIdp(context, { alive: true, webkitNeedsServer: true });
      const [a, b] = await twoTabs(context);
      await a.goto('dashboard.html');
      await b.goto('dashboard.html');
      await expect(a.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
      await expect(b.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();

      await a.locator('travel-nav').getByRole('button', { name: 'Sign out' }).click();
      await a.waitForURL(/\/tplan\/index\.html/);
      // RP-initiated logout: identifies the client and the registered landing page
      expect(idp.logoutParams!.has('client_id')).toBe(true);
      expect(idp.logoutParams!.has('id_token_hint')).toBe(true);
      expect(new URL(idp.logoutParams!.get('post_logout_redirect_uri')!).pathname).toBe('/tplan/index.html');
      expect(idp.alive).toBe(false);

      // The other tab hears about it over BroadcastChannel / storage events, then re-validates
      // the session: all of it asynchronous, so every assertion gets the same generous budget.
      await expect(b.locator('#session-ended-notice')).toBeVisible({ timeout: 15_000 });
      await expect(b.locator('travel-nav').getByRole('button', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
      // WP-03, one notice: the session notice is the message and carries Sign in (this is a wide viewport, no bottom
      // bar), so the dashboard's own "please sign in" block stays hidden: the person has exactly one Sign in to press.
      await expect(b.locator('#session-ended-notice').getByRole('button', { name: 'Sign in' })).toBeVisible();
      await expect(b.locator('#dashboard-login-prompt')).toBeHidden();
      // the tab that logged out says nothing about "session ended"
      await expect(a.locator('#session-ended-notice')).toHaveCount(0);
    });

    test('signing in in tab A signs tab B in', async ({ context }) => {
      const idp = await mockSessionIdp(context, { alive: false, webkitNeedsServer: true });
      const [a, b] = await twoTabs(context);
      await b.goto('index.html?home');
      await expect(signInControl(b)).toBeVisible();
      await expect(b.locator('#landing-login-btn')).not.toHaveAttribute('data-signed-in', /.*/);

      await a.goto('index.html?home');
      const authorize = a.waitForRequest(isAuthorizeNavigation);
      await signInControl(a).click();
      await idp.completeLogin(a, new URL((await authorize).url()));

      await expect(b.locator('#landing-login-btn')).toHaveAttribute('data-signed-in', '', { timeout: 15_000 });
      await expect(b.locator('#landing-login-btn')).toHaveText('Go to dashboard');
    });
  });
}

test.describe('@qa-noauth Sign up when the browser may already hold an SSO session', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  // "This browser had a signed-in session lately", seeded once (not on every navigation: the app
  // must be the one to clear it). The load-time recovery (session-recovery.spec.ts) would restore
  // such a session before the user could click Sign up, so it is recorded as already spent for
  // this tab session: these tests are about the Sign up probe that remains after it.
  const withHint = (page: Page) =>
    page.addInitScript((k) => {
      if (sessionStorage.getItem('e2e.hintSeeded')) return;
      sessionStorage.setItem('e2e.hintSeeded', '1');
      sessionStorage.setItem('travelmap.auth.recoveryAttempt', String(Date.now()));
      localStorage.setItem(k, String(Date.now()));
    }, HINT_KEY);

  async function clickSignUp(page: Page): Promise<void> {
    await page.goto('index.html?home');
    await expect(page.locator('#landing-signup-btn')).toBeVisible();
    await page.locator('#landing-signup-btn').click();
  }

  test('a session is alive but the app looks signed out: Sign up ends signed in, not on a dead-end page', async ({ page, context }) => {
    // A browser where the hidden iframe cannot answer: silent check says "no session" although
    // the SSO cookie is alive. Emulated by answering iframe authorize requests with login_required
    // while the top-level request still sees the session (silentCheckBlind).
    const idp = await mockSessionIdp(context, { alive: true, silentCheckBlind: true, webkitNeedsServer: true });
    await prepare(page);
    await withHint(page);
    await clickSignUp(page);

    await expect(page).toHaveURL(/\/tplan\/dashboard\.html/, { timeout: 15_000 });
    await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
    expect(idp.navigations).toEqual(['auth?prompt=none']); // never reached the registration page
    await expect(page.locator('#mock-kc-registration')).toHaveCount(0);
  });

  test('a recent session but Keycloak has none: the probe answers login_required and the form opens once', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: false });
    await prepare(page);
    await withHint(page);
    await clickSignUp(page);

    await expect(page.locator('#mock-kc-registration')).toBeVisible({ timeout: 15_000 });
    expect(idp.navigations).toEqual(['auth?prompt=none', 'registrations']);
    await page.goto('index.html?home'); // back on the app's origin to read its storage
    expect(await page.evaluate((k) => localStorage.getItem(k), HINT_KEY)).toBeNull(); // learned: no session
  });

  test('no recent session in this browser: straight to the registration form (no extra round trip)', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: false });
    await prepare(page);
    await clickSignUp(page);
    await expect(page.locator('#mock-kc-registration')).toBeVisible({ timeout: 15_000 });
    expect(idp.navigations).toEqual(['registrations']);
  });

  test('Sign in with a live session completes silently', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: true, silentCheckBlind: true, webkitNeedsServer: true });
    await prepare(page);
    await page.goto('index.html?home');
    await signInControl(page).click();
    await expect(page).toHaveURL(/\/tplan\/dashboard\.html/, { timeout: 15_000 });
    await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
    expect(idp.navigations).toEqual(['auth']);
  });
});

test.describe('@qa-noauth "can\'t reach the sign-in service" explains the browser permission', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  const HINT =
    'If your browser asked to access devices on your local network, choose Allow: it is how this browser reaches the sign-in service from here.';

  test('an unreachable sign-in service shows the second paragraph under the message', async ({ page, context }) => {
    const idp = await mockSessionIdp(context, { alive: false });
    idp.down = true;
    await page.goto('dashboard.html');
    const state = page.locator('#auth-unavailable');
    await expect(state).toBeVisible({ timeout: 10_000 });
    await expect(state.getByRole('alert').locator('p')).toHaveText([
      /This page needs you to be signed in/,
      HINT,
    ]);
  });

  test('in Spanish for a Spanish browser', async ({ browser }) => {
    const context = await browser.newContext({ locale: 'es-AR', storageState: { cookies: [], origins: [] } });
    const page = await context.newPage();
    const idp = await mockSessionIdp(context, { alive: false });
    idp.down = true;
    await page.goto('dashboard.html');
    await expect(page.locator('#auth-unavailable .auth-unavailable-hint')).toHaveText(
      'Si tu navegador te pidió acceder a dispositivos de tu red local, elegí Permitir: es la forma en que este navegador llega al servicio de inicio de sesión desde aquí.',
      { timeout: 10_000 },
    );
    await context.close();
  });
});
