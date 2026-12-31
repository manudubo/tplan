import { expect, test } from './fixtures/kc-admin';
import { signIn } from './fixtures/realStack';
import {
  API_URL, NOTICE, PASSWORD, TOKEN_URL, KEYCLOAK_URL, REALM, cleanupRealStack,
  auth, bearerOf, createTripViaApi, expOf, gateRefreshes, kcAdminApi, newBrowserContext, requireRealStack, sidOf, signInWithPassword,
  signUpVerified, stays, trackApi, trackBearer, trackLoginRedirects, trackNavigations, trackRefreshes, uniqueEmail,
  virtualAuthenticator, withRealm, withoutWebAuthn,
} from './fixtures/realStackApp';
import type { Api } from './fixtures/realStackApp';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';

/**
 * REAL-STACK SESSION STATES. The session states of docs/design/REAL-STACK-COVERAGE.md that a fake IdP can
 * only imitate, produced here on the REAL stack (built frontend, Keycloak 26.6.1, Hono backend, Postgres)
 * with Keycloak's administrative API instead of waiting for them: end ONE session of two devices, disable
 * or delete the user, shorten the SSO limits, hold the app's refreshes on the network.
 *
 * Every test asserts both what the user sees (notice, redirects, sign-in prompt, the page left as it was)
 * and what the servers did (status codes of the real backend, the session list of Keycloak's admin API).
 * Own user per test, deleted in a finally; every realm setting is restored (withRealm); no test depends on
 * another. Chromium only (CDP virtual authenticator); CI runs it with --workers=1 because realm settings
 * are global to the throwaway Keycloak. Same preconditions and guard as real-stack-journeys.spec.ts.
 */

test.describe.configure({ mode: 'default' });
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });
test.setTimeout(180_000);

test.describe('Real-stack session states (admin-produced; real Keycloak, backend, Postgres, built frontend)', () => {
  test.beforeEach(async ({ request, browserName, baseURL, page }) => {
    await requireRealStack(request, browserName, baseURL);
    await stubMapThirdParty(page);
    await stubWidgetApis(page);
  });

  // Realm settings back and every user deleted, also when a test timed out (its own `finally` may not have run).
  test.afterEach(async () => {
    await cleanupRealStack();
  });

  // ------------------------------------------------------------------------
  // 1. Two devices: the admin ends ONE session
  // ------------------------------------------------------------------------
  test('1. two devices, one SSO session deleted by the admin (DELETE /sessions/{id}): that device gets the notice, the other keeps refreshing and calling the API', async ({ page, browser, request, kcAdmin }) => {
    const email = uniqueEmail('rs-2dev');
    const { cdp } = await virtualAuthenticator(page);
    const bearerA = trackBearer(page);
    const loginsA = trackLoginRedirects(page);
    const visitedA = trackNavigations(page);
    const deviceB = await newBrowserContext(browser);
    try {
      await withRealm(request, { accessTokenLifespan: 12 }, async () => {
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const admin = await kcAdminApi(request);
        const userId = await admin.userId(email);
        expect(await admin.setPassword(userId, PASSWORD)).toBe(204);

        // Device B: another browser that signs in with the password through the real Keycloak pages.
        const pageB = await deviceB.newPage();
        await stubMapThirdParty(pageB);
        await stubWidgetApis(pageB);
        await withoutWebAuthn(pageB);
        const bearerB = trackBearer(pageB);
        const refreshesB = trackRefreshes(pageB);
        const noticeB = trackLoginRedirects(pageB);
        const apiB = trackApi(pageB);
        await signInWithPassword(pageB, email, PASSWORD);

        const tokenA = await bearerOf(bearerA);
        const tokenB = await bearerOf(bearerB);
        expect(sidOf(tokenA)).not.toBe(sidOf(tokenB));
        await expect.poll(async () => (await admin.sessions(userId)).map((s) => s.id).sort(), { message: 'Keycloak lists both devices' }).toEqual([sidOf(tokenA), sidOf(tokenB)].sort());
        const authorizeA = loginsA.count;
        const navigationsA = visitedA.length;

        // Admin action: delete device A's session only.
        expect(await admin.deleteSession(sidOf(tokenA))).toBe(204);
        await expect.poll(async () => (await admin.sessions(userId)).map((s) => s.id), { message: "only B's session is left" }).toEqual([sidOf(tokenB)]);

        // A: the next refresh is refused, the page says so and stays where it is.
        const notice = page.locator(NOTICE);
        await expect(notice).toBeVisible({ timeout: 45_000 });
        await expect(notice).toContainText('Your session ended. Sign in to continue.');
        await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign in' })).toBeVisible();
        await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeHidden();
        await stays(() => `${loginsA.count}/${visitedA.length}`, 8);
        expect(loginsA.count, 'no automatic login').toBe(authorizeA);
        expect(visitedA.length, 'no navigation').toBe(navigationsA);

        // B: untouched. It refreshed by itself (200 each time), calls the API, shows no notice, never left the app.
        await expect.poll(() => refreshesB.length, { message: 'device B refreshed on its own', timeout: 45_000 }).toBeGreaterThanOrEqual(1);
        expect(refreshesB.every((s) => s === 200)).toBe(true);
        await expect(pageB.locator(NOTICE)).toHaveCount(0);
        await expect(pageB.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
        expect(noticeB.count).toBe(1); // its own sign-in, nothing else
        // Its own session answers the real API: a reload makes the app call it with a fresh token.
        apiB.length = 0;
        await pageB.reload();
        await expect(pageB.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
        await expect.poll(() => apiB.some((c) => c.path === '/api/trips' && c.status === 200), { message: 'device B loaded its trips' }).toBe(true);
        expect((await admin.sessions(userId)).map((s) => s.id)).toEqual([sidOf(tokenB)]);

        // B signs out: now Keycloak has nothing left of this user.
        await pageB.locator('travel-nav').getByRole('button', { name: 'Sign out' }).click();
        await pageB.waitForURL(/\/tplan\/index\.html/);
        await expect.poll(async () => (await admin.sessions(userId)).length).toBe(0);
      });
    } finally {
      await deviceB.close();
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 2. The user is disabled
  // ------------------------------------------------------------------------
  test('2. user disabled by the admin: session ended notice, refresh refused, the API accepts the unexpired token and then refuses it; re-enabled, the data is still there', async ({ page, browser, request, kcAdmin }) => {
    const email = uniqueEmail('rs-off');
    const { cdp } = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    const loginRedirects = trackLoginRedirects(page);
    let device: Awaited<ReturnType<typeof signIn>> | undefined;
    try {
      await withRealm(request, { accessTokenLifespan: 25 }, async () => {
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const tripId = await createTripViaApi(request, await bearerOf(bearer), 'Real stack: disabled user');
        const admin = await kcAdminApi(request);
        const userId = await admin.userId(email);
        // A second session with its own real tokens (password sign-in through Keycloak's browser flow), for API-level checks.
        expect(await admin.setPassword(userId, PASSWORD)).toBe(204);
        await kcAdmin.moveCredentialFirst(email, 'password');
        device = await signIn(browser, email, PASSWORD);
        await page.goto(`trip.html?tripId=${tripId}`);
        await expect(page.locator('#trip-title')).toHaveText('Real stack: disabled user');
        const authorizeBefore = loginRedirects.count;
        expect((await admin.sessions(userId)).length).toBeGreaterThanOrEqual(2);

        expect(await admin.setEnabled(userId, false)).toBe(204);

        // Keycloak refuses to renew anything of a disabled user ...
        const refresh = await request.post(TOKEN_URL, { form: { grant_type: 'refresh_token', client_id: 'japan-trip-frontend', refresh_token: device.tokens.refresh_token } });
        expect(refresh.status()).toBe(400);
        expect(((await refresh.json()) as { error: string }).error).toBe('invalid_grant');
        const userinfo = await request.get(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/userinfo`, { headers: auth(device.tokens.access_token) });
        expect(userinfo.status(), 'userinfo sees the disabled user even for an unexpired token').toBe(401);

        // ... the backend is stateless (JWKS): the unexpired access token still works until it expires, then it does not.
        const during = await request.get(`${API_URL}/api/trips`, { headers: auth(device.tokens.access_token) });
        expect(during.status(), 'documented trade-off: a signed token is accepted until exp, whatever Keycloak knows').toBe(200);
        await expect.poll(async () => (await request.get(`${API_URL}/api/trips`, { headers: auth(device!.tokens.access_token) })).status(), { message: 'the API refuses the token once it expired', timeout: 40_000 }).toBe(401);

        // The open app: its refresh is refused too -> notice, same page, no redirect.
        const notice = page.locator(NOTICE);
        await expect(notice).toBeVisible({ timeout: 45_000 });
        await expect(notice).toContainText('Your session ended. Sign in to continue.');
        await expect(page.locator('#trip-title')).toHaveText('Real stack: disabled user');
        await stays(() => String(loginRedirects.count), 8);
        expect(loginRedirects.count).toBe(authorizeBefore);

        // While disabled, signing in through Keycloak does not work either.
        const attempt = await browser.newContext();
        const attemptPage = await attempt.newPage();
        await attemptPage.goto(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/auth?client_id=japan-trip-frontend&redirect_uri=${encodeURIComponent('http://localhost:5173/tplan/silent-check-sso.html')}&response_type=code&scope=openid&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256`);
        await attemptPage.locator('input[name="username"]').fill(email);
        await attemptPage.locator('input[name="username"]').press('Enter');
        await expect(attemptPage.locator('input[name="password"], #authenticateWebAuthnButton, #input-error, .alert-error, [role="alert"]').first()).toBeVisible();
        await attempt.close();

        // Re-enabled: Sign in (the notice's button, a passkey) works and the trip created before is still there.
        expect(await admin.setEnabled(userId, true)).toBe(204);
        await notice.getByRole('button', { name: 'Sign in' }).click();
        await page.waitForURL(new RegExp(`/tplan/trip\\.html\\?tripId=${tripId}`));
        await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
        await expect(page.locator(NOTICE)).toHaveCount(0);
        await expect(page.locator('#trip-title')).toHaveText('Real stack: disabled user');
        const list = (await (await request.get(`${API_URL}/api/trips`, { headers: auth(await bearerOf(bearer)) })).json()) as Api<Array<{ id: number }>>;
        expect(list.data!.map((t) => t.id)).toEqual([tripId]);
      });
    } finally {
      await device?.context.close();
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 3. The user is deleted
  // ------------------------------------------------------------------------
  test('3. user deleted by the admin: notice, the token dies with its lifetime, the owner\'s public trip stays up; the same address signing up again gets its own empty account (F1)', async ({ page, browser, request, kcAdmin }) => {
    const email = uniqueEmail('rs-gone');
    const { cdp } = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    const loginRedirects = trackLoginRedirects(page);
    const again = await newBrowserContext(browser);
    try {
      await withRealm(request, { accessTokenLifespan: 15 }, async () => {
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const token = await bearerOf(bearer);
        const tripId = await createTripViaApi(request, token, 'Real stack: deleted user', { is_public: true });
        const trip = (await (await request.get(`${API_URL}/api/trips/${tripId}`, { headers: auth(token) })).json()) as Api<{ public_slug: string }>;
        const slug = trip.data!.public_slug;
        expect((await request.get(`${API_URL}/api/public/trips/${slug}`)).status()).toBe(200);
        await page.goto(`trip.html?tripId=${tripId}`);
        await expect(page.locator('#trip-title')).toHaveText('Real stack: deleted user');
        const authorizeBefore = loginRedirects.count;

        const admin = await kcAdminApi(request);
        const userId = await admin.userId(email);
        expect(await admin.deleteUser(userId)).toBe(204);

        // The open app finds out at its next refresh: notice, same page, no redirect.
        const notice = page.locator(NOTICE);
        await expect(notice).toBeVisible({ timeout: 45_000 });
        await expect(notice).toContainText('Your session ended. Sign in to continue.');
        await expect(page.locator('#trip-title')).toHaveText('Real stack: deleted user');
        await stays(() => String(loginRedirects.count), 8);
        expect(loginRedirects.count).toBe(authorizeBefore);
        // The backend is stateless: the token is refused once it has expired, not because the user is gone.
        await expect.poll(async () => (await request.get(`${API_URL}/api/trips`, { headers: auth(token) })).status(), { timeout: 40_000 }).toBe(401);
        // Nothing of the app's data was removed with the Keycloak account: the public link of its owner still works.
        expect((await request.get(`${API_URL}/api/public/trips/${slug}`)).status()).toBe(200);

        // Someone signs up again with the same address: Keycloak makes a NEW user (new subject). The app never merges two
        // accounts by e-mail, but F1 (ACC-01) heals this case: the e-mail is verified and the travelmap-recovery client
        // (configured in this stack) confirms that the old identity no longer exists, so the old row is erased with its
        // trips and the new sign-up gets its own empty account (it used to answer 409 email_conflict on every call).
        const second = await again.newPage();
        await stubMapThirdParty(second);
        await stubWidgetApis(second);
        await virtualAuthenticator(second);
        const secondBearer = trackBearer(second);
        const secondApi = trackApi(second);
        await signUpVerified(second, email, kcAdmin.setEmailVerified);
        // The greeting can show from the dashboard's skeleton ("My Trips") before the page's own GET /api/users/me has
        // provisioned the new row (d8f104e5 paints the last list first). Wait for that answer, so the read below is a
        // read of an existing row (200) and not a race with the page over who creates it (201 with the old status codes, users.ts BE-08 point 4).
        await expect.poll(() => secondApi.some((c) => c.path === '/api/users/me' && c.method === 'GET' && c.status < 300), { timeout: 20_000 }).toBe(true);
        const me = await request.get(`${API_URL}/api/users/me`, { headers: auth(await bearerOf(secondBearer)) });
        expect(me.status()).toBe(200);
        expect(secondApi.some((c) => c.path === '/api/users/me' && c.status === 409)).toBe(false);
        // The old account's data went with its row: its public link is gone, and the page neither blames the
        // connection nor claims a conflict.
        expect((await request.get(`${API_URL}/api/public/trips/${slug}`)).status()).toBe(404);
        await expect(second.getByText("We couldn't load your trips")).toHaveCount(0);
        await expect(second.getByText('This address already has an account')).toHaveCount(0);
      });
    } finally {
      await again.close();
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 4. SSO idle timeout
  // ------------------------------------------------------------------------
  test('4. SSO idle timeout: Keycloak never hears from the tab (network held), the session idles out, the next refresh is refused -> notice; a reload is anonymous; Sign in starts a new session', async ({ page, context, request, kcAdmin }) => {
    const email = uniqueEmail('rs-idle');
    const { cdp } = await virtualAuthenticator(page);
    const refreshes = await gateRefreshes(page);
    const loginRedirects = trackLoginRedirects(page);
    try {
      await withRealm(request, { accessTokenLifespan: 8, ssoSessionIdleTimeout: 20 }, async () => {
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const authorizeBefore = loginRedirects.count;
        const admin = await kcAdminApi(request);
        const userId = await admin.userId(email);
        expect((await admin.sessions(userId)).length).toBe(1);

        // From now on the tab cannot reach Keycloak's token endpoint (as if offline): the session is kept, nothing is shown.
        refreshes.hold();
        await expect.poll(() => refreshes.held(), { message: 'the app tried to refresh and was cut off', timeout: 30_000 }).toBeGreaterThanOrEqual(1);
        await expect(page.locator(NOTICE)).toHaveCount(0);
        await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();

        // Keycloak lets the idle session go (admin view: no session left).
        await expect.poll(async () => (await admin.sessions(userId)).length, { message: 'the idle session is gone from Keycloak', timeout: 120_000, intervals: [2000] }).toBe(0);

        // The network comes back (a real offline -> online): the refresh is answered 400 invalid_grant -> notice.
        refreshes.release();
        await context.setOffline(true);
        await context.setOffline(false);
        const notice = page.locator(NOTICE);
        await expect(notice).toBeVisible({ timeout: 45_000 });
        await expect(notice).toContainText('Your session ended. Sign in to continue.');
        expect(refreshes.statuses.at(-1), 'refused by Keycloak, not by the network').toBe(400);
        expect(loginRedirects.count, 'no automatic login').toBe(authorizeBefore);

        // A reload is simply anonymous (no stale notice) and Sign in works again.
        await page.reload();
        await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign in' })).toBeVisible();
        await expect(page.locator(NOTICE)).toHaveCount(0);
        await page.locator('travel-nav').getByRole('button', { name: 'Sign in' }).click();
        await page.waitForURL(/\/tplan\/(dashboard|index)\.html/);
        await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
        expect((await admin.sessions(userId)).length).toBe(1);
      });
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 5. SSO max lifespan: activity does not help
  // ------------------------------------------------------------------------
  test('5. SSO max lifespan: the tab refreshes happily until the session reaches its maximum, then the refresh is refused and the notice appears', async ({ page, request, kcAdmin }) => {
    const email = uniqueEmail('rs-max');
    const { cdp } = await virtualAuthenticator(page);
    const refreshes = trackRefreshes(page);
    const loginRedirects = trackLoginRedirects(page);
    try {
      await withRealm(request, { accessTokenLifespan: 8, ssoSessionMaxLifespan: 30 }, async () => {
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const authorizeBefore = loginRedirects.count;
        const admin = await kcAdminApi(request);
        const userId = await admin.userId(email);

        // Activity keeps an idle limit away, not the maximum: refreshes work (200) until the limit, then 400.
        const notice = page.locator(NOTICE);
        await expect(notice).toBeVisible({ timeout: 60_000 });
        await expect(notice).toContainText('Your session ended. Sign in to continue.');
        expect(refreshes.length).toBeGreaterThanOrEqual(2);
        expect(refreshes.slice(0, -1).every((s) => s === 200), `refreshes: ${refreshes.join(',')}`).toBe(true);
        expect(refreshes.at(-1)).toBe(400);
        await expect.poll(async () => (await admin.sessions(userId)).length, { message: 'Keycloak dropped the session at its maximum' }).toBe(0);
        await stays(() => String(loginRedirects.count), 8);
        expect(loginRedirects.count).toBe(authorizeBefore);
      });
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 6. A write while the access token cannot be renewed for a moment
  // ------------------------------------------------------------------------
  /** Editor state helpers shared by the two write tests. */
  async function openEditor(page: import('@playwright/test').Page, tripId: number, name: string): Promise<void> {
    await page.goto(`trip-edit.html?tripId=${tripId}#trip`);
    await expect(page.locator('#trip-name')).toHaveValue(name);
    await expect(page.locator('#save-status')).toHaveAttribute('data-state', /idle|saved/);
  }
  const tripName = async (request: import('@playwright/test').APIRequestContext, token: string, id: number): Promise<string> =>
    ((await (await request.get(`${API_URL}/api/trips/${id}`, { headers: auth(token) })).json()) as Api<{ name: string }>).data!.name;

  test('6. editing while the expired token cannot be renewed for a moment: the write is refused once (401), the app revalidates, retries once and saves it exactly once, with no notice', async ({ page, request, kcAdmin }) => {
    const email = uniqueEmail('rs-write');
    const { cdp } = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    const refreshes = await gateRefreshes(page);
    const api = trackApi(page);
    try {
      await withRealm(request, { accessTokenLifespan: 8 }, async () => {
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const tripId = await createTripViaApi(request, await bearerOf(bearer), 'Before the edit');
        // Keycloak "comes back" the moment the backend has refused the token: the revalidation after a 401 then succeeds.
        await page.route(`${API_URL}/api/**`, async (route) => {
          if (route.request().method() === 'OPTIONS') return route.fallback();
          const res = await route.fetch();
          if (res.status() === 401) refreshes.release();
          return route.fulfill({ response: res });
        });
        await openEditor(page, tripId, 'Before the edit');

        refreshes.hold(); // the 8 s token is always about to expire: the app wants to renew it before writing and cannot
        api.length = 0;
        await page.locator('#trip-name').fill('After the edit');
        await expect(page.locator('#save-status')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });

        const patches = api.filter((c) => c.method === 'PATCH' && c.path === `/api/trips/${tripId}`);
        expect(patches.map((c) => c.status), JSON.stringify(api)).toEqual([401, 200]);
        expect(refreshes.held(), 'the first renewal was cut off').toBeGreaterThanOrEqual(1);
        await expect(page.locator(NOTICE)).toHaveCount(0);
        await expect(page.locator('#trip-name')).toHaveValue('After the edit');
        // What the real server stored: the new name, once, and still one trip.
        const token = await bearerOf(bearer);
        expect(await tripName(request, token, tripId)).toBe('After the edit');
        const list = (await (await request.get(`${API_URL}/api/trips`, { headers: auth(token) })).json()) as Api<unknown[]>;
        expect(list.data).toHaveLength(1);
      });
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 7. A write after the session is gone: nothing is lost on the page, nothing half-written on the server
  // ------------------------------------------------------------------------
  test('7. editing after the admin ended the session: the editor says the change is not saved and keeps the typed text, the server stored nothing; Sign in returns to the editor with the typed text recovered from the device queue and saved (FP-01)', async ({ page, browser, request, kcAdmin }) => {
    const email = uniqueEmail('rs-dead');
    const { cdp } = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    const refreshes = await gateRefreshes(page);
    const api = trackApi(page);
    const loginRedirects = trackLoginRedirects(page);
    let second: Awaited<ReturnType<typeof signIn>> | undefined;
    try {
      await withRealm(request, { accessTokenLifespan: 8 }, async () => {
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const tripId = await createTripViaApi(request, await bearerOf(bearer), 'Before the dead session');
        const admin = await kcAdminApi(request);
        const userId = await admin.userId(email);
        expect(await admin.setPassword(userId, PASSWORD)).toBe(204);
        await kcAdmin.moveCredentialFirst(email, 'password');
        await page.route(`${API_URL}/api/**`, async (route) => {
          if (route.request().method() === 'OPTIONS') return route.fallback();
          const res = await route.fetch();
          if (res.status() === 401) refreshes.release();
          return route.fulfill({ response: res });
        });
        await openEditor(page, tripId, 'Before the dead session');

        // The session dies while the page cannot hear about it (refreshes held), then the user types.
        refreshes.hold();
        expect(await admin.logoutUser(userId)).toBe(204);
        await expect.poll(async () => (await admin.sessions(userId)).length).toBe(0);
        api.length = 0;
        await page.locator('#trip-name').fill('Typed after the session died');

        const notice = page.locator(NOTICE);
        await expect(notice).toBeVisible({ timeout: 30_000 });
        await expect(notice).toContainText('Your session ended. Sign in to continue.');
        await expect(page.locator('#save-status')).toHaveAttribute('data-state', 'error');
        await expect(page.locator('#te-banners')).toContainText('Your latest changes are not saved yet');
        await expect(page.locator('#te-banners')).toContainText('Sign in again to keep saving');
        await expect(page.locator('#trip-name'), 'the typed text is still on the page').toHaveValue('Typed after the session died');
        expect(new URL(page.url()).pathname).toBe('/tplan/trip-edit.html');
        expect(api.filter((c) => c.method === 'PATCH').every((c) => c.status === 401), JSON.stringify(api)).toBe(true);
        await stays(() => `${loginRedirects.count}/${api.length}`, 8);
        expect(refreshes.statuses.at(-1), 'Keycloak refused the renewal').toBe(400);

        // The real server stored nothing (read with the tokens of a new session of the same user).
        second = await signIn(browser, email, PASSWORD);
        expect(await tripName(request, second.tokens.access_token, tripId)).toBe('Before the dead session');
        await admin.deleteSession(sidOf(second.tokens.access_token));

        // Sign in (passkey) comes back to the editor of the same trip. The sign-in is a full-page trip to Keycloak.
        await notice.getByRole('button', { name: 'Sign in' }).click();
        await page.waitForURL(new RegExp(`/tplan/trip-edit\\.html\\?tripId=${tripId}`));
        await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
        await expect(page.locator(NOTICE)).toHaveCount(0);
        // Back from the sign-in the editor is on #route with the trip details card folded (09-editor-ia.md): unfold it.
        if (!(await page.locator('#trip-name').isVisible())) await page.locator('#trip-details-toggle').click();
        await expect(page.locator('#trip-name')).toBeVisible();
        // FP-01: the change typed before the sign-in was kept in the device queue (editor-persistent-queue.md): the
        // reopened editor already shows it and sends it to the server, so there is nothing left for the F2 draft offer.
        await expect(page.locator('#trip-name')).toHaveValue('Typed after the session died');
        await expect(page.locator('#save-status')).toHaveAttribute('data-state', 'saved', { timeout: 20_000 });
        expect(await tripName(request, await bearerOf(bearer), tripId)).toBe('Typed after the session died');
        await expect(page.locator('#te-draft-banner')).toHaveText('');
        // The editor keeps working and saves a new edit.
        await page.locator('#trip-name').fill('Retyped after signing in');
        await expect(page.locator('#save-status')).toHaveAttribute('data-state', 'saved', { timeout: 20_000 });
        expect(await tripName(request, await bearerOf(bearer), tripId)).toBe('Retyped after signing in');
      });
    } finally {
      await second?.context.close();
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 8. Offline longer than the access token lives, then back online
  // ------------------------------------------------------------------------
  test('8. offline until the access token has expired, an edit made offline, then online: the session is kept (no notice, refresh 200), the edit is saved by the real API', async ({ page, context, request, kcAdmin }) => {
    const email = uniqueEmail('rs-offline');
    const { cdp } = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    const refreshes = trackRefreshes(page);
    try {
      await withRealm(request, { accessTokenLifespan: 8 }, async () => {
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const token0 = await bearerOf(bearer);
        const tripId = await createTripViaApi(request, token0, 'Before going offline');
        const admin = await kcAdminApi(request);
        const userId = await admin.userId(email);
        await openEditor(page, tripId, 'Before going offline');
        const lastToken = await bearerOf(bearer);

        await context.setOffline(true);
        await expect.poll(() => Date.now() > expOf(lastToken) * 1000 + 1000, { message: 'the access token the tab holds has expired', timeout: 20_000 }).toBe(true);
        await page.locator('#trip-name').fill('Edited while offline');
        await expect(page.locator('#save-status')).toHaveAttribute('data-state', /offline|saving|error/);
        await expect(page.locator(NOTICE)).toHaveCount(0);

        await context.setOffline(false);
        await expect(page.locator('#save-status')).toHaveAttribute('data-state', 'saved', { timeout: 40_000 });
        await expect(page.locator(NOTICE)).toHaveCount(0);
        await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
        expect(refreshes.length).toBeGreaterThanOrEqual(1);
        expect(refreshes.every((s) => s === 200), `refreshes: ${refreshes.join(',')}`).toBe(true);
        expect((await admin.sessions(userId)).length, 'the session was never lost').toBe(1);
        expect(await tripName(request, await bearerOf(bearer), tripId)).toBe('Edited while offline');
      });
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 9. Two tabs of one browser with refresh-token rotation on
  // ------------------------------------------------------------------------
  test('9. two tabs with refresh-token rotation on (one reuse allowed, the realm default): both refresh with 200s, and reloading one tab does not end the session of the other', async ({ page, context, request, kcAdmin }) => {
    const email = uniqueEmail('rs-tabs');
    const { cdp } = await virtualAuthenticator(page);
    try {
      await withRealm(request, { revokeRefreshToken: true, refreshTokenMaxReuse: 1, accessTokenLifespan: 10 }, async () => {
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const refreshesA = trackRefreshes(page);
        const loginsA = trackLoginRedirects(page);
        const tabB = await context.newPage();
        await stubMapThirdParty(tabB);
        await stubWidgetApis(tabB);
        const refreshesB = trackRefreshes(tabB);
        await tabB.goto('dashboard.html');
        await expect(tabB.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
        const admin = await kcAdminApi(request);
        const userId = await admin.userId(email);

        // Steady state: each tab did its own code exchange and keeps its own chain; every renewal answers 200 in both.
        await expect.poll(() => Math.min(refreshesA.length, refreshesB.length), { message: 'both tabs refreshed twice', timeout: 60_000 }).toBeGreaterThanOrEqual(2);
        expect(refreshesA.every((s) => s === 200), `tab A: ${refreshesA.join(',')}`).toBe(true);
        expect(refreshesB.every((s) => s === 200), `tab B: ${refreshesB.join(',')}`).toBe(true);
        expect((await admin.sessions(userId)).length).toBe(1);

        // Reloading B (any navigation in this multi-page app) is another code exchange for the same SSO session and client.
        // Found on Keycloak 26.6.1 with the pre-round-2 app: A's next renewal was answered 400, reuse detection ended the whole
        // session and BOTH tabs showed the notice (finding F10). Fixed on main (PR #48 and Keycloak 26.8.1): kept as the regression.
        const authorizeBefore = loginsA.count;
        const aBefore = refreshesA.length;
        const bBefore = refreshesB.length;
        await tabB.reload();
        await expect(tabB.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
        await expect.poll(() => Math.min(refreshesA.length - aBefore, refreshesB.length - bBefore), { message: 'both tabs renewed again after the reload', timeout: 60_000 }).toBeGreaterThanOrEqual(2);
        expect(refreshesA.every((s) => s === 200), `tab A: ${refreshesA.join(',')}`).toBe(true);
        expect(refreshesB.every((s) => s === 200), `tab B: ${refreshesB.join(',')}`).toBe(true);
        await expect(page.locator(NOTICE)).toHaveCount(0);
        await expect(tabB.locator(NOTICE)).toHaveCount(0);
        expect((await admin.sessions(userId)).length, 'the SSO session is still there').toBe(1);
        expect(loginsA.count).toBe(authorizeBefore);
      });
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 10. Cross-tab sign-in
  // ------------------------------------------------------------------------
  test('10. cross-tab sign-in: signed out everywhere, signing in in one tab signs the other tab in without a click or a redirect', async ({ page, context, request, kcAdmin }) => {
    const email = uniqueEmail('rs-xtab');
    const { cdp } = await virtualAuthenticator(page);
    try {
      await signUpVerified(page, email, kcAdmin.setEmailVerified);
      const admin = await kcAdminApi(request);
      const userId = await admin.userId(email);
      const tabB = await context.newPage();
      await stubMapThirdParty(tabB);
      await stubWidgetApis(tabB);
      const loginsB = trackLoginRedirects(tabB);
      const apiB = trackApi(tabB);
      await tabB.goto('dashboard.html');
      await expect(tabB.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();

      // Tab A signs out: both tabs are anonymous, Keycloak has no session.
      await page.locator('travel-nav').getByRole('button', { name: 'Sign out' }).click();
      await page.waitForURL(/\/tplan\/index\.html/);
      await expect(tabB.locator('travel-nav').getByRole('button', { name: 'Sign in' })).toBeVisible();
      await expect.poll(async () => (await admin.sessions(userId)).length).toBe(0);

      // Tab A signs in again (passkey, no username typed): tab B follows by itself.
      const apiBefore = apiB.length;
      await page.locator('travel-nav').getByRole('button', { name: 'Sign in' }).click();
      await page.waitForURL(/\/tplan\/(dashboard|index)\.html/);
      await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
      await expect(tabB.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
      // The dashboard itself follows the navbar: the sign-in prompt is gone and the account and trips are loaded again
      // (regression: the page used to keep asking the user to sign in under a "Sign out" button).
      // (B has no virtual authenticator, so the new-account "set a password" dialog may cover it: DOM and API are the evidence.)
      await expect.poll(() => apiB.slice(apiBefore).some((c) => c.path === '/api/users/me' && c.status === 200), { message: 'tab B loaded the account with the adopted session' }).toBe(true);
      await expect(tabB.locator('#dashboard-login-prompt')).toBeHidden();
      await expect(tabB.locator('#dashboard-greeting')).toContainText(/Hello|My Trips/);
      await expect.poll(() => apiB.slice(apiBefore).some((c) => c.path === '/api/trips' && c.status === 200), { message: 'tab B loaded the trips again' }).toBe(true);
      expect(loginsB.count, 'tab B never went to Keycloak: it adopted the session').toBe(0);
      expect(new URL(tabB.url()).pathname).toBe('/tplan/dashboard.html');
      expect((await admin.sessions(userId)).length).toBe(1);
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 11. Return-to after sign-in
  // ------------------------------------------------------------------------
  test('11. deep links while signed out: the editor sends the visitor to Keycloak and back to the same trip; the view page shows nothing private and its Sign in returns to the same trip', async ({ page, request, kcAdmin }) => {
    const email = uniqueEmail('rs-return');
    const { cdp } = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    try {
      await signUpVerified(page, email, kcAdmin.setEmailVerified);
      const tripId = await createTripViaApi(request, await bearerOf(bearer), 'Deep link trip');
      const admin = await kcAdminApi(request);
      const userId = await admin.userId(email);
      const signOut = async () => {
        await page.goto('dashboard.html');
        await page.locator('travel-nav').getByRole('button', { name: 'Sign out' }).click();
        await page.waitForURL(/\/tplan\/index\.html/);
        await expect.poll(async () => (await admin.sessions(userId)).length).toBe(0);
      };

      // The view page, signed out: no trip data, a way to sign in, and after it the same trip.
      await signOut();
      const apiAnon = trackApi(page);
      await page.goto(`trip.html?tripId=${tripId}`);
      await expect(page.locator('#trip-login-btn')).toBeVisible();
      await expect(page.locator('body')).not.toContainText('Deep link trip');
      expect(apiAnon.filter((c) => c.status === 200 && c.path.includes('/trips/')), 'no private trip data was served').toEqual([]);
      await page.locator('#trip-login-btn').click();
      await page.waitForURL(new RegExp(`/tplan/trip\\.html\\?tripId=${tripId}`));
      await expect(page.locator('#trip-title')).toHaveText('Deep link trip');
      await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();

      // The editor, signed out: it goes to Keycloak by itself (nothing to show) and comes back to the same trip.
      await signOut();
      await page.goto(`trip-edit.html?tripId=${tripId}#route`);
      await page.waitForURL(new RegExp(`/tplan/trip-edit\\.html\\?tripId=${tripId}`), { timeout: 30_000 });
      await expect(page.locator('#trip-name-heading')).toHaveText('Deep link trip');
      await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
      expect((await admin.sessions(userId)).length).toBe(1);
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 12. A device clock that is wrong
  // ------------------------------------------------------------------------
  /** Make the browser's Date wrong by `ms` from the first byte (timers keep their normal speed) and prove it is. */
  async function wrongClock(page: import('@playwright/test').Page, ms: number): Promise<void> {
    await page.context().clock.install({ time: new Date(Date.now() + ms) });
    await page.goto('');
    const drift = (await page.evaluate(() => Date.now())) - Date.now();
    expect(Math.abs(drift - ms), `the page's clock is ${ms} ms off (measured ${drift})`).toBeLessThan(5_000);
  }

  test('12a. device clock 10 minutes AHEAD: the token is not taken for expired (no refresh before each call), the app works and nothing is refused', async ({ page, request, kcAdmin }) => {
    // CLOCK-SKEW-01: this journey measured a 5 s token on the CI stack although the realm was patched to 300 s first, because
    // idp-session-hardening's withShortTokens left access.token.lifespan=5 on the SPA client, which outranks the realm value. It now
    // clears the attribute and checks it, so the token lives 300 s here and 'no renewal before each call' can be judged. If this
    // fails again, the evidence below (where and when each renewal was asked, and the token's own life) is in the message.
    const email = uniqueEmail('rs-ahead');
    const { cdp } = await virtualAuthenticator(page);
    const refreshes = trackRefreshes(page);
    const bearer = trackBearer(page);
    const api = trackApi(page);
    // Evidence for the day this fails: where and when each renewal was asked, and the token's own life.
    const renewalLog: string[] = [];
    const t0 = Date.now();
    page.on('request', (r) => {
      if (r.url().includes('/protocol/openid-connect/token') && r.postData()?.includes('grant_type=refresh_token')) {
        renewalLog.push(`+${Date.now() - t0}ms on ${page.url().replace(/^https?:\/\/[^/]+/, '')}`);
      }
    });
    try {
      // The CI realm issues 5-second tokens (so expiry specs are quick); the premise of this journey is the real
      // five-minute token, whose freshness the skew correction must preserve.
      await withRealm(request, { accessTokenLifespan: 300 }, async () => {
        await wrongClock(page, 10 * 60_000);
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const tripId = await createTripViaApi(request, await bearerOf(bearer), 'Clock ahead');
        for (const where of [`trip.html?tripId=${tripId}`, `trip-edit.html?tripId=${tripId}#trip`, 'dashboard.html']) {
          await page.goto(where);
          await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
        }
        await expect(page.locator('#dashboard-greeting')).toContainText(/Hello|My Trips/);
        // keycloak-js corrects for the skew (iat of the token vs the local clock): a five-minute token is fresh, so no
        // renewal is started by three page loads, and no call is refused.
        await stays(() => `${refreshes.length}/${api.length}`, 8);
        const life = (() => {
          try {
            const c = JSON.parse(Buffer.from(bearer.value.split('.')[1]!, 'base64url').toString()) as { iat: number; exp: number };
            return `token life ${c.exp - c.iat}s, iat ${c.iat}, local now ${Math.floor(Date.now() / 1000)}`;
          } catch {
            return 'token not readable';
          }
        })();
        expect(refreshes, `no renewal; asked: ${renewalLog.join(' | ')}; ${life}`).toEqual([]);
        // GET /api/agent/status is the editor's once-per-tab probe of the planner agent: 404 is its normal answer while
        // AI_AGENT_ENABLED is off (the default), so it is not a refusal of the session.
        expect(api.filter((c) => c.status >= 400 && c.path !== '/api/agent/status'), JSON.stringify(api)).toEqual([]);
        await expect(page.locator(NOTICE)).toHaveCount(0);
      });
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  test('12b. device clock 10 minutes BEHIND: keycloak-js corrects for the skew, so a token that really expired was already renewed and the edit is saved without a refused call', async ({ page, request, kcAdmin }) => {
    const email = uniqueEmail('rs-behind');
    const { cdp } = await virtualAuthenticator(page);
    const refreshes = trackRefreshes(page);
    const bearer = trackBearer(page);
    const api = trackApi(page);
    try {
      await withRealm(request, { accessTokenLifespan: 45 }, async () => {
        await wrongClock(page, -10 * 60_000);
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const tripId = await createTripViaApi(request, await bearerOf(bearer), 'Clock behind');
        await openEditor(page, tripId, 'Clock behind');
        const held = await bearerOf(bearer);
        // The token the tab held really expires after 45 s of the server's time; the device clock says ten minutes less.
        await expect.poll(() => Date.now() > expOf(held) * 1000 + 1_000, { message: 'the first token has really expired', timeout: 60_000 }).toBe(true);
        api.length = 0;
        await page.locator('#trip-name').fill('Edited on a slow clock');
        await expect(page.locator('#save-status')).toHaveAttribute('data-state', 'saved', { timeout: 30_000 });
        // The write carried a good token: the skew correction made the app renew it, nothing was refused.
        expect(api.filter((c) => c.method === 'PATCH').map((c) => c.status), JSON.stringify(api)).toEqual([200]);
        expect(refreshes.length).toBeGreaterThanOrEqual(1);
        expect(refreshes.every((s) => s === 200), `refreshes: ${refreshes.join(',')}`).toBe(true);
        await expect(page.locator(NOTICE)).toHaveCount(0);
        expect(await tripName(request, await bearerOf(bearer), tripId)).toBe('Edited on a slow clock');
      });
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 13. Remember me
  // ------------------------------------------------------------------------
  test('13. "Remember me" (realm option on): a remembered session gets the long idle limit and a persistent cookie, an ordinary one the short idle limit and a session cookie', async ({ browser, request, kcAdmin }) => {
    const remembered = uniqueEmail('rs-rm');
    const ordinary = uniqueEmail('rs-nrm');
    const contexts = await Promise.all([newBrowserContext(browser), newBrowserContext(browser)]);
    try {
      await kcAdmin.createUser(remembered, PASSWORD);
      await kcAdmin.createUser(ordinary, PASSWORD);
      // New Keycloak users get the passkey-enrolment required action by default; these two sign in with the password.
      await kcAdmin.clearRequiredActions(remembered);
      await kcAdmin.clearRequiredActions(ordinary);
      await withRealm(request, {
        rememberMe: true, accessTokenLifespan: 8, ssoSessionIdleTimeout: 20, ssoSessionIdleTimeoutRememberMe: 600, ssoSessionMaxLifespanRememberMe: 72_000,
      }, async () => {
        const admin = await kcAdminApi(request);
        const pages = await Promise.all(contexts.map((c) => c.newPage()));
        const gates = await Promise.all(contexts.map((c) => gateRefreshes(c)));
        for (const p of pages) { await stubMapThirdParty(p); await stubWidgetApis(p); await withoutWebAuthn(p); }
        await signInWithPassword(pages[0]!, remembered, PASSWORD, { rememberMe: true });
        await signInWithPassword(pages[1]!, ordinary, PASSWORD, { rememberMe: false });
        const ids = [await admin.userId(remembered), await admin.userId(ordinary)];
        const sessions = [await admin.sessions(ids[0]!), await admin.sessions(ids[1]!)];
        expect(sessions.map((s) => s.length)).toEqual([1, 1]);
        expect(sessions[0]![0]!.rememberMe, 'Keycloak marks the remembered session').toBe(true);
        expect(sessions[1]![0]!.rememberMe ?? false).toBe(false);
        const identity = await Promise.all(contexts.map(async (c) => (await c.cookies(`${KEYCLOAK_URL}/realms/${REALM}/`)).find((k) => k.name === 'KEYCLOAK_IDENTITY')));
        expect(identity[0]!.expires, 'persistent cookie when remembered').toBeGreaterThan(Date.now() / 1000);
        expect(identity[1]!.expires, 'session cookie otherwise').toBe(-1);

        // Neither tab can talk to Keycloak for a while: the ordinary session idles out (20 s), the remembered one does not.
        gates.forEach((g) => g.hold());
        await expect.poll(async () => (await admin.sessions(ids[1]!)).length, { message: 'the ordinary session idled out', timeout: 120_000, intervals: [2000] }).toBe(0);
        expect((await admin.sessions(ids[0]!)).length, 'the remembered session is still alive').toBe(1);
        for (const g of gates) g.release();
        await contexts[0]!.setOffline(true);
        await contexts[1]!.setOffline(true);
        await contexts[0]!.setOffline(false);
        await contexts[1]!.setOffline(false);
        await expect(pages[1]!.locator(NOTICE)).toBeVisible({ timeout: 45_000 });
        await expect.poll(() => gates[0]!.statuses.length, { timeout: 45_000 }).toBeGreaterThanOrEqual(1);
        expect(gates[0]!.statuses.at(-1)).toBe(200);
        await expect(pages[0]!.locator(NOTICE)).toHaveCount(0);
        await expect(pages[0]!.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
        expect((await admin.sessions(ids[0]!)).length, 'the remembered session is still there').toBe(1);
      });
    } finally {
      await Promise.all(contexts.map((c) => c.unrouteAll({ behavior: 'ignoreErrors' })));
      await Promise.all(contexts.map((c) => c.close()));
      await kcAdmin.deleteUser(remembered);
      await kcAdmin.deleteUser(ordinary);
    }
  });
});
