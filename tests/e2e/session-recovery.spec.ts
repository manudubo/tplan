import { test, expect, type Page, type Request } from '@playwright/test';
import { mockApi } from './fixtures/mockApi';
import { mockSessionIdp } from './fixtures/mockSessionIdp';

/**
 * @qa-noauth: load-time session recovery (docs/design/SESSION-MANAGEMENT.md, G7). A browser that
 * blocks third-party cookies/iframes answers "anonymous" to the hidden check-sso iframe although
 * the Keycloak session is alive; with the recent-session hint the app asks once, top-level, with
 * prompt=none. Against the stateful fake IdP (fixtures/mockSessionIdp.ts, `silentCheckBlind`).
 *
 *   VITE_API_URL=http://localhost:8787/api VITE_KEYCLOAK_URL=http://localhost:8080 \
 *   VITE_KEYCLOAK_REALM=japan-trip VITE_KEYCLOAK_CLIENT_ID=japan-trip-frontend npm run build
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test session-recovery --project=chromium
 */

const HINT_KEY = 'travelmap.auth.hint';
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: '390px phone', width: 390, height: 844 },
];

const isAuthorizeNavigation = (r: Request) =>
  r.isNavigationRequest() && r.frame() === r.frame().page().mainFrame() && r.url().includes('/protocol/openid-connect/auth');

// The fake user's id: a returning user already has the per-device passkey campaign cookie, so the
// dashboard does not send them to Keycloak's passkey enrolment.
test.beforeEach(async ({ context }) => {
  await context.addCookies([{ name: 'pnk_session-user-1', value: '1', domain: 'localhost', path: '/' }]);
});

/** "This browser had a signed-in session lately", seeded once so the app is the one to clear it. */
const withHint = (page: Page) =>
  page.addInitScript((k) => {
    if (sessionStorage.getItem('e2e.hintSeeded')) return;
    sessionStorage.setItem('e2e.hintSeeded', '1');
    localStorage.setItem(k, String(Date.now()));
  }, HINT_KEY);

const hintOf = (page: Page) => page.evaluate((k) => localStorage.getItem(k), HINT_KEY);

/**
 * Where the signed-in / signed-out state shows depends on the layout (WP-18, no duplicated controls):
 * phones carry it once, in the fixed bottom bar (Account / Sign in) and keep Sign out on the account
 * page; the desktop top bar keeps Sign in and Sign out.
 */
const isPhone = (page: Page) => (page.viewportSize()?.width ?? 1280) <= 640;
const signedInMarker = (page: Page) =>
  isPhone(page)
    ? page.locator('bottom-nav').getByRole('link', { name: 'Account' })
    : page.locator('travel-nav').getByRole('button', { name: 'Sign out' });
const signInControl = (page: Page) =>
  isPhone(page)
    ? page.locator('bottom-nav').getByRole('button', { name: 'Sign in' })
    : page.locator('travel-nav').getByRole('button', { name: 'Sign in' });
/**
 * Sign out the way each layout offers it. Returns the Keycloak navigations seen up to the click, so the caller can
 * assert what follows without assuming how many probes an engine made on the way (a phone opens the account page
 * first, a new document that may ask once more; WebKit and Chromium do not agree on when).
 */
const signOutNow = async (page: Page, idp: { navigations: string[]; silentCheckBlind: boolean }): Promise<string[]> => {
  if (isPhone(page)) {
    // The account page does not try the top-level recovery: it needs the hidden check to see the session, as in a
    // browser that allows it. Only this step stops being blind; the recovery on the dashboard already happened.
    idp.silentCheckBlind = false;
    await page.goto('profile.html');
    // The account page fills in the address only once the session is known: wait for that, not for a count.
    await expect(page.locator('#profile-email')).not.toBeEmpty({ timeout: 15_000 });
    await expect(signedInMarker(page)).toBeVisible();
    const seen = [...idp.navigations];
    await page.locator('#btn-logout').click();
    idp.silentCheckBlind = true; // back to the browser under test for the reload that follows
    return seen;
  }
  const seen = [...idp.navigations];
  await page.locator('travel-nav').getByRole('button', { name: 'Sign out' }).click();
  return seen;
};

/**
 * The recovery is over: the probe was made (n in total on this IdP) and the app cleared its attempt marker, which it
 * does once the sign-in succeeded. On a phone the Account item is there from the first paint, so it proves nothing;
 * without this the next step (a reload, opening the account page) can land in the middle of the recovery.
 */
const RECOVERY_ATTEMPT_KEY = 'travelmap.auth.recoveryAttempt';
const recoveryDone = async (page: Page, idp: { navigations: string[] }, n: number) => {
  await expect.poll(() => idp.navigations.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(n);
  await expect
    .poll(
      async () => {
        try {
          return await page.evaluate((k) => sessionStorage.getItem(k), RECOVERY_ATTEMPT_KEY);
        } catch {
          return 'navigating'; // the document is being replaced
        }
      },
      { timeout: 15_000 },
    )
    .toBeNull();
};

for (const viewport of VIEWPORTS) {
  test.describe(`@qa-noauth load-time recovery, ${viewport.name}`, () => {
    test.use({ storageState: { cookies: [], origins: [] }, viewport: { width: viewport.width, height: viewport.height } });

    test('iframe blocked, session alive: one prompt=none and the user ends signed in on the page they opened', async ({ page, context }) => {
      const idp = await mockSessionIdp(context, { alive: true, silentCheckBlind: true, webkitNeedsServer: true });
      await mockApi(page, { trips: [] });
      await withHint(page);

      await page.goto('dashboard.html?recovered=1');
      await recoveryDone(page, idp, 1);
      await expect(signedInMarker(page)).toBeVisible({ timeout: 15_000 });
      // return-to preserved: the registered page was only the redirect URI
      await expect(page).toHaveURL(/\/tplan\/dashboard\.html\?recovered=1(#.*)?$/, { timeout: 15_000 });
      await expect.poll(() => idp.navigations, { timeout: 15_000 }).toEqual(['auth?prompt=none']); // one extra redirect, nothing else
      await expect(page.locator('#session-ended-notice')).toHaveCount(0);
      await expect(page.locator('#mock-kc')).toHaveCount(0);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);

      // A successful recovery clears the attempt marker (PR #66, docs/audits/mobile-session-passkey-2026-10-19.md),
      // so a reload in the same tab recovers again and the user stays signed in: one prompt=none per
      // document, never a loop (the marker is set again before each attempt).
      await page.reload();
      await recoveryDone(page, idp, 2);
      await expect(signedInMarker(page)).toBeVisible({ timeout: 15_000 });
      await expect(page).toHaveURL(/\/tplan\/dashboard\.html\?recovered=1(#.*)?$/, { timeout: 15_000 });
      await expect.poll(() => idp.navigations, { timeout: 15_000 }).toEqual(['auth?prompt=none', 'auth?prompt=none']);
    });

    test('hint but the session is dead: one attempt, then anonymous without error and without a loop', async ({ page, context }) => {
      const idp = await mockSessionIdp(context, { alive: false });
      const authorizations: string[] = [];
      page.on('request', (r) => { if (isAuthorizeNavigation(r)) authorizations.push(r.url()); });
      await mockApi(page, { trips: [] });
      await withHint(page);

      await page.goto('dashboard.html');
      await expect(page.locator('#dashboard-login-prompt')).toBeVisible({ timeout: 15_000 });
      await expect(signInControl(page)).toBeVisible();
      expect(new URL(page.url()).pathname).toBe('/tplan/dashboard.html');
      expect(page.url()).not.toContain('error=');
      await expect(page.locator('#session-ended-notice')).toHaveCount(0);
      await expect(page.locator('#auth-unavailable')).toBeHidden();
      expect(await hintOf(page)).toBeNull(); // learned: no session

      await page.reload();
      await expect(page.locator('#dashboard-login-prompt')).toBeVisible();
      await page.goto('profile.html');
      await expect(page.locator('travel-nav')).toBeVisible();
      expect(authorizations.length).toBeLessThanOrEqual(1);
      expect(idp.navigations).toEqual(['auth?prompt=none']);
    });

    test('the attempt marker alone stops the loop: even with the hint back, the same tab does not ask twice', async ({ page, context }) => {
      const idp = await mockSessionIdp(context, { alive: false });
      await mockApi(page, { trips: [] });
      await withHint(page);
      await page.goto('dashboard.html');
      await expect(page.locator('#dashboard-login-prompt')).toBeVisible({ timeout: 15_000 });

      await page.evaluate((k) => localStorage.setItem(k, String(Date.now())), HINT_KEY); // e.g. another tab signed in
      await page.reload();
      await expect(page.locator('#dashboard-login-prompt')).toBeVisible();
      expect(idp.navigations).toEqual(['auth?prompt=none']);
    });

    test('no hint: no recovery, the anonymous visitor is not redirected', async ({ page, context }) => {
      const idp = await mockSessionIdp(context, { alive: true, silentCheckBlind: true, webkitNeedsServer: true });
      await mockApi(page, { trips: [] });
      await page.goto('dashboard.html');
      await expect(page.locator('#dashboard-login-prompt')).toBeVisible({ timeout: 15_000 });
      expect(idp.navigations).toEqual([]);
    });

    test('a public demo page never recovers, even with the hint', async ({ page, context }) => {
      const idp = await mockSessionIdp(context, { alive: true, silentCheckBlind: true, webkitNeedsServer: true });
      await withHint(page);
      await page.goto('tokyo.html');
      await expect(page.locator('#map')).toBeVisible();
      await expect(page.locator('travel-nav')).toBeAttached(); // app bootstrap done (networkidle never settles with live tiles)
      expect(idp.navigations).toEqual([]);
      expect(new URL(page.url()).pathname).toBe('/tplan/tokyo.html');
    });

    test('Sign out then reload: no recovery, the user stays signed out', async ({ page, context }) => {
      const idp = await mockSessionIdp(context, { alive: true, silentCheckBlind: true, webkitNeedsServer: true });
      await mockApi(page, { trips: [] });
      await withHint(page);
      await page.goto('dashboard.html');
      await recoveryDone(page, idp, 1);
      await expect(signedInMarker(page)).toBeVisible({ timeout: 15_000 });
      await expect.poll(() => idp.navigations).toEqual(['auth?prompt=none']);

      // phones sign out from the account page, the desktop from the top bar
      const beforeSignOut = await signOutNow(page, idp);
      await page.waitForURL(/\/tplan\/index\.html/);
      expect(idp.alive).toBe(false);
      await expect(signInControl(page)).toBeVisible();

      // If some other tab put the hint back, the recovery marker no longer blocks (it is cleared after
      // a successful recovery, PR #66): the reload makes at most ONE prompt=none probe, Keycloak has no
      // session any more (login_required), and the user stays signed out without a loop.
      await page.evaluate((k) => localStorage.setItem(k, String(Date.now())), HINT_KEY);
      await page.reload();
      await expect(signInControl(page)).toBeVisible();
      expect(idp.alive).toBe(false);
      // The signed-out page is drawn BEFORE the probe is sent, so wait for it (WebKit is slower
      // here than Chromium) and then make sure nothing more follows.
      // what led to the click (a phone opened the account page first), then the sign out and the one probe of the reload
      const expected = [...beforeSignOut, 'logout', 'auth?prompt=none'];
      await expect.poll(() => idp.navigations, { timeout: 15_000 }).toEqual(expected);
      await expect(signInControl(page)).toBeVisible();
      expect(idp.navigations).toHaveLength(expected.length);
      await expect.poll(() => hintOf(page)).toBeNull(); // the probe learned there is no session
    });
  });
}
