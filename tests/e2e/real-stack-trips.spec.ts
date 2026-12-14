import { expect, test } from './fixtures/kc-admin';
import { signIn } from './fixtures/realStack';
import {
  API_URL, NOTICE, PASSWORD, cleanupRealStack, auth, bearerOf, createTripViaApi, newBrowserContext, requireRealStack, signUpVerified, stays,
  trackApi, trackBearer, uniqueEmail, virtualAuthenticator,
} from './fixtures/realStackApp';
import type { Api } from './fixtures/realStackApp';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';

/**
 * REAL-STACK TRIPS: who may touch whose data, public links, deleting, and what two tabs and a double click do, all
 * through the real backend and Postgres with real Keycloak tokens (and the built frontend where the UI is the point).
 * Same preconditions, guard, users and hygiene as real-stack-sessions.spec.ts; nothing here changes realm settings.
 * Trip creation is rate-limited per user and per IP by the backend (contract-api.spec.ts burns the IP budget last in CI),
 * so each test creates only a handful of trips.
 */

test.describe.configure({ mode: 'default' });
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });
test.setTimeout(90_000);

interface Row { id: number; name: string; public_slug?: string; is_public?: boolean }

test.describe('Real-stack trips (real Keycloak, backend, Postgres; built frontend)', () => {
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
  // 1. Another user's data
  // ------------------------------------------------------------------------
  test('1. two real users: B can neither read, change nor delete A\'s trip or its children (404, nothing changes); no token is 401; the lists are separate', async ({ browser, request, kcAdmin }) => {
    const emailA = uniqueEmail('rs-owner-a');
    const emailB = uniqueEmail('rs-other-b');
    let a: Awaited<ReturnType<typeof signIn>> | undefined;
    let b: Awaited<ReturnType<typeof signIn>> | undefined;
    try {
      for (const e of [emailA, emailB]) {
        await kcAdmin.createUser(e, PASSWORD);
        await kcAdmin.clearRequiredActions(e);
      }
      a = await signIn(browser, emailA, PASSWORD);
      b = await signIn(browser, emailB, PASSWORD);
      const tokenA = a.tokens.access_token;
      const tokenB = b.tokens.access_token;
      const mine = auth(tokenA);
      const theirs = auth(tokenB);

      const tripId = await createTripViaApi(request, tokenA, 'A private trip');
      const dest = await request.post(`${API_URL}/api/trips/${tripId}/destinations`, { headers: mine, data: { city_name: 'Kyoto', country: 'Japan', lat: 35.0116, lng: 135.7681, order_index: 0 } });
      expect(dest.status()).toBe(201);
      const destId = ((await dest.json()) as Api<{ id: number }>).data!.id;
      const day = await request.post(`${API_URL}/api/trips/${tripId}/destinations/${destId}/days`, { headers: mine, data: { date: '2026-08-01', order_index: 0 } });
      expect(day.status(), await day.text()).toBe(201);
      const dayId = ((await day.json()) as Api<{ id: number }>).data!.id;
      const act = await request.post(`${API_URL}/api/trips/${tripId}/destinations/${destId}/days/${dayId}/activities`, { headers: mine, data: { name: 'Fushimi Inari', lat: 34.9671, lng: 135.7727, order_index: 0 } });
      expect(act.status(), await act.text()).toBe(201);
      const actId = ((await act.json()) as Api<{ id: number }>).data!.id;

      const base = `${API_URL}/api/trips/${tripId}`;
      const child = `${base}/destinations/${destId}`;
      const grandchild = `${child}/days/${dayId}`;
      const attempts: Array<[string, string, unknown?]> = [
        ['GET', base], ['PATCH', base, { name: 'hijacked' }], ['DELETE', base],
        ['GET', `${base}/destinations`], ['POST', `${base}/destinations`, { city_name: 'Evil', country: 'JP', lat: 1, lng: 1, order_index: 5 }],
        ['PATCH', child, { city_name: 'Evil' }], ['DELETE', child], ['GET', `${child}/hotel`], ['PUT', `${child}/hotel`, { name: 'H', lat: 1, lng: 1 }],
        ['GET', `${child}/days`], ['POST', `${child}/days`, { date: '2026-08-02', order_index: 1 }], ['PATCH', grandchild, { date: '2026-08-09' }], ['DELETE', grandchild],
        ['GET', `${grandchild}/activities`], ['POST', `${grandchild}/activities`, { name: 'Evil', lat: 1, lng: 1, order_index: 3 }],
        ['PATCH', `${grandchild}/activities/${actId}`, { name: 'Evil' }], ['DELETE', `${grandchild}/activities/${actId}`],
        ['POST', `${grandchild}/activities/reorder`, { ordered_ids: [actId] }],
      ];
      for (const [method, url, data] of attempts) {
        const res = await request.fetch(url, { method, headers: theirs, ...(data === undefined ? {} : { data }) });
        expect(res.status(), `B ${method} ${url.replace(API_URL, '')}`).toBe(404);
        const noToken = await request.fetch(url, { method, ...(data === undefined ? {} : { data }) });
        expect(noToken.status(), `no token ${method} ${url.replace(API_URL, '')}`).toBe(401);
      }

      // Nothing of A's changed, and the lists are separate.
      const detail = (await (await request.get(base, { headers: mine })).json()) as Api<{ name: string; destinations: Array<{ city_name: string; days: Array<{ activities: Array<{ name: string }> }> }> }>;
      expect(detail.data!.name).toBe('A private trip');
      expect(detail.data!.destinations).toHaveLength(1);
      expect(detail.data!.destinations[0]!.city_name).toBe('Kyoto');
      expect(detail.data!.destinations[0]!.days[0]!.activities.map((x) => x.name)).toEqual(['Fushimi Inari']);
      expect(((await (await request.get(`${API_URL}/api/trips`, { headers: theirs })).json()) as Api<Row[]>).data).toEqual([]);
      expect(((await (await request.get(`${API_URL}/api/trips`, { headers: mine })).json()) as Api<Row[]>).data!.map((t) => t.id)).toEqual([tripId]);

      // Private means private on the public route too, and B cannot make it public.
      const slug = ((await (await request.get(base, { headers: mine })).json()) as Api<Row>).data!.public_slug!;
      expect((await request.get(`${API_URL}/api/public/trips/${slug}`)).status()).toBe(404);
      expect((await request.patch(base, { headers: theirs, data: { is_public: true } })).status()).toBe(404);
      expect((await request.get(`${API_URL}/api/public/trips/${slug}`)).status()).toBe(404);
    } finally {
      await a?.context.close();
      await b?.context.close();
      await kcAdmin.deleteUser(emailA);
      await kcAdmin.deleteUser(emailB);
    }
  });

  // ------------------------------------------------------------------------
  // 2. Public link
  // ------------------------------------------------------------------------
  test('2. public link: shared in the editor, an anonymous browser reads it with no credentials; unshared it is gone; shared again a NEW link works and the revoked one stays dead (F8, ID-D06); Stop sharing… rotates the slug and the old link stays dead; deleted it is gone for good', async ({ page, browser, request, kcAdmin }) => {
    const email = uniqueEmail('rs-share');
    const { cdp } = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    const visitor = await newBrowserContext(browser);
    try {
      await signUpVerified(page, email, kcAdmin.setEmailVerified);
      const token = await bearerOf(bearer);
      const tripId = await createTripViaApi(request, token, 'A trip to share');
      const row = async () => ((await (await request.get(`${API_URL}/api/trips/${tripId}`, { headers: auth(await bearerOf(bearer)) })).json()) as Api<Row>).data!;
      const privateSlug = (await row()).public_slug!;
      expect(privateSlug).toMatch(/^[0-9a-f-]{36}$/);
      expect((await request.get(`${API_URL}/api/public/trips/${privateSlug}`)).status(), 'private: not found').toBe(404);

      // Share it in the editor (the "Review and share" step).
      await page.goto(`trip-edit.html?tripId=${tripId}#share`);
      const toggle = page.locator('#trip-public');
      await expect(toggle).toBeVisible();
      const shared = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/trips/${tripId}`));
      await toggle.check();
      expect((await shared).status()).toBe(200);
      await expect(page.locator('#save-status')).toHaveAttribute('data-state', 'saved');
      const sharedRow = await row();
      const slug = sharedRow.public_slug!;
      expect(slug, 'publishing gives a fresh slug (F8)').not.toBe(privateSlug);
      await expect(page.locator('#public-link')).toHaveValue(new RegExp(`slug=${slug}`));
      expect(sharedRow.is_public).toBe(true);

      // An anonymous browser: the trip is shown, the owner's controls are not, and no request carries credentials.
      const guest = await visitor.newPage();
      await stubMapThirdParty(guest);
      await stubWidgetApis(guest);
      const guestAuthorized: string[] = [];
      guest.on('request', (r) => { if (r.url().startsWith(`${API_URL}/`) && r.headers()['authorization']) guestAuthorized.push(r.url()); });
      const guestApi = trackApi(guest);
      await guest.goto(`trip.html?slug=${slug}`);
      await expect(guest.locator('#trip-title')).toHaveText('A trip to share');
      await expect(guest.locator('#trip-edit-link')).toBeHidden();
      expect(guestAuthorized, 'the visitor sent no credentials').toEqual([]);
      expect(guestApi.some((c) => c.path === `/api/public/trips/${slug}` && c.status === 200)).toBe(true);
      const publicBody = (await (await request.get(`${API_URL}/api/public/trips/${slug}`)).json()) as Api<Record<string, unknown>>;
      expect(JSON.stringify(publicBody)).not.toContain(email);
      expect(publicBody.data).not.toHaveProperty('user_id');

      // Unshared: the same visitor gets nothing.
      await page.goto(`trip-edit.html?tripId=${tripId}#share`);
      const unshared = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/trips/${tripId}`));
      await page.locator('#trip-public').uncheck();
      expect((await unshared).status()).toBe(200);
      expect((await request.get(`${API_URL}/api/public/trips/${slug}`)).status()).toBe(404);
      await guest.reload();
      await expect(guest.locator('#trip-title')).not.toHaveText('A trip to share');

      // Shared again: a NEW address; the one that was revoked stays dead (F8 / ID-D06).
      await page.goto(`trip-edit.html?tripId=${tripId}#share`);
      const again = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/trips/${tripId}`));
      await page.locator('#trip-public').check();
      expect((await again).status()).toBe(200);
      const newSlug = (await row()).public_slug!;
      expect(newSlug, 'the slug was rotated').not.toBe(slug);
      expect((await request.get(`${API_URL}/api/public/trips/${slug}`)).status(), 'the revoked link stays dead').toBe(404);
      expect((await request.get(`${API_URL}/api/public/trips/${newSlug}`)).status()).toBe(200);

      // F8 / PRD-03: "Stop sharing…" (the one stop action, shown only while public) asks first, then makes the trip private
      // AND replaces the slug in one server call; the old address stays a 404 even after sharing again.
      await page.goto(`trip-edit.html?tripId=${tripId}#share`);
      const revoked = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith(`/api/trips/${tripId}/share/revoke`));
      await page.locator('#stop-sharing').click();
      await page.locator('#stop-sharing-confirm').click();
      expect((await revoked).status()).toBe(200);
      await expect(page.locator('#stop-sharing-status')).toContainText('Sharing stopped');
      await expect(page.locator('#trip-public')).not.toBeChecked();
      await expect(page.locator('#stop-sharing'), 'a private trip offers nothing to stop').toBeHidden();
      const afterRevoke = await row();
      expect(afterRevoke.is_public).toBe(false);
      expect(afterRevoke.public_slug, 'the slug was rotated').not.toBe(newSlug);
      expect((await request.get(`${API_URL}/api/public/trips/${newSlug}`)).status()).toBe(404);
      const reshared = page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/trips/${tripId}`));
      await page.locator('#trip-public').check();
      expect((await reshared).status()).toBe(200);
      const finalSlug = (await row()).public_slug!;
      expect((await request.get(`${API_URL}/api/public/trips/${slug}`)).status(), 'the first link stays dead').toBe(404);
      expect((await request.get(`${API_URL}/api/public/trips/${newSlug}`)).status(), 'the revoked link stays dead').toBe(404);
      expect((await request.get(`${API_URL}/api/public/trips/${finalSlug}`)).status()).toBe(200);

      // Deleted: gone for good, for the owner and the visitor.
      const del = await request.delete(`${API_URL}/api/trips/${tripId}`, { headers: auth(await bearerOf(bearer)) });
      expect(del.status()).toBe(200);
      expect((await request.get(`${API_URL}/api/public/trips/${finalSlug}`)).status()).toBe(404);
      expect((await request.get(`${API_URL}/api/trips/${tripId}`, { headers: auth(await bearerOf(bearer)) })).status()).toBe(404);
    } finally {
      await visitor.close();
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 3. Delete from the editor; a second tab on the same trip
  // ------------------------------------------------------------------------
  test('3. delete a trip in the editor: the real DELETE, the dashboard says so and the card is gone, children and public link are gone; a second tab still on the editor learns "deleted elsewhere" and loses nothing else', async ({ page, context, request, kcAdmin }) => {
    const email = uniqueEmail('rs-del');
    const { cdp } = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    try {
      await signUpVerified(page, email, kcAdmin.setEmailVerified);
      const token = await bearerOf(bearer);
      const keep = await createTripViaApi(request, token, 'Trip to keep');
      const doomed = await createTripViaApi(request, token, 'Trip to delete', { is_public: true });
      const dest = await request.post(`${API_URL}/api/trips/${doomed}/destinations`, { headers: auth(token), data: { city_name: 'Osaka', country: 'Japan', lat: 34.6937, lng: 135.5023, order_index: 0 } });
      const destId = ((await dest.json()) as Api<{ id: number }>).data!.id;
      const slug = ((await (await request.get(`${API_URL}/api/trips/${doomed}`, { headers: auth(token) })).json()) as Api<Row>).data!.public_slug!;
      expect((await request.get(`${API_URL}/api/public/trips/${slug}`)).status()).toBe(200);

      // Tab two: the same editor, open.
      const other = await context.newPage();
      await stubMapThirdParty(other);
      await stubWidgetApis(other);
      const otherApi = trackApi(other);
      await other.goto(`trip-edit.html?tripId=${doomed}#trip`);
      await expect(other.locator('#trip-name')).toHaveValue('Trip to delete');

      // Tab one deletes it.
      await page.goto(`trip-edit.html?tripId=${doomed}#trip`);
      await expect(page.locator('#trip-name')).toHaveValue('Trip to delete');
      await page.locator('#delete-trip-btn').click();
      await expect(page.locator('#delete-trip-confirm')).toBeVisible();
      const deleted = page.waitForResponse((r) => r.request().method() === 'DELETE' && r.url().endsWith(`/api/trips/${doomed}`));
      await page.locator('#delete-trip-confirm').click();
      expect((await deleted).status()).toBe(200);
      await page.waitForURL(/\/tplan\/dashboard\.html/);
      await expect(page.locator('.toast--success')).toContainText('Trip to delete');
      await expect(page.locator('#trips-grid .trip-card:not(.trip-card--skeleton)')).toHaveCount(1);
      await expect(page.locator('#trips-grid')).toContainText('Trip to keep');

      // The server: the trip, its children and its public link are gone; the other trip is untouched.
      const fresh = auth(await bearerOf(bearer));
      expect((await request.get(`${API_URL}/api/trips/${doomed}`, { headers: fresh })).status()).toBe(404);
      expect((await request.get(`${API_URL}/api/trips/${doomed}/destinations`, { headers: fresh })).status()).toBe(404);
      expect((await request.get(`${API_URL}/api/trips/${doomed}/destinations/${destId}/hotel`, { headers: fresh })).status()).toBe(404);
      expect((await request.get(`${API_URL}/api/public/trips/${slug}`)).status()).toBe(404);
      expect(((await (await request.get(`${API_URL}/api/trips`, { headers: fresh })).json()) as Api<Row[]>).data!.map((t) => t.id)).toEqual([keep]);

      // Tab two does not know yet: its next edit is refused by the real API (404), the editor says why and keeps the session.
      otherApi.length = 0;
      await other.locator('#trip-name').fill('Edited in a tab of a deleted trip');
      await expect.poll(() => otherApi.some((c) => c.method === 'PATCH' && c.status === 404), { message: 'the real API refused the write' }).toBe(true);
      await expect(other.locator('#te-banners')).toContainText('deleted elsewhere');
      await expect(other.locator(NOTICE)).toHaveCount(0);
      await expect(other.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
      await stays(() => String(otherApi.length), 6);
      expect(otherApi.filter((c) => c.method === 'PATCH'), 'one refused write, no retry storm').toHaveLength(1);
      expect((await request.get(`${API_URL}/api/trips/${doomed}`, { headers: fresh })).status(), 'the edit did not resurrect it').toBe(404);
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 4. Rapid double action
  // ------------------------------------------------------------------------
  test('4. a double click on "Create" in the dashboard modal creates ONE trip', async ({ page, request, kcAdmin }) => {
    const email = uniqueEmail('rs-dbl');
    const { cdp } = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    const api = trackApi(page);
    try {
      await signUpVerified(page, email, kcAdmin.setEmailVerified);
      await page.locator('#empty-state-create-btn').click(); // a new account has no trips: the one create action is inside the empty state
      await page.locator('#trip-name').fill('Double click');
      await page.getByRole('button', { name: 'Pick dates' }).click();
      await page.locator('#trip-start').fill('2026-08-01');
      await page.locator('#trip-end').fill('2026-08-05');
      api.length = 0;
      await page.locator('#create-trip-form [type="submit"]').dblclick();
      await page.waitForURL(/\/tplan\/trip-edit\.html\?tripId=\d+/);
      await stays(() => String(api.length), 6);
      const posts = api.filter((c) => c.method === 'POST' && c.path === '/api/trips');
      const list = ((await (await request.get(`${API_URL}/api/trips`, { headers: auth(await bearerOf(bearer)) })).json()) as Api<Row[]>).data!;
      expect({ posts: posts.length, stored: list.length }, JSON.stringify(api)).toEqual({ posts: 1, stored: 1 });
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });
});

