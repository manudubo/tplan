import { expect, test } from './fixtures/kc-admin';
import { probe, probeReport } from './fixtures/probe';
import { signedInMarker, signInControl, signUpControl } from './fixtures/sessionControls';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import type { APIRequestContext, CDPSession, Page, Request } from '@playwright/test';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';
import { confirmDestDates } from './fixtures/editorHelpers';
import { expectNoSideScroll, settleMap } from './fixtures/sideScroll';

/**
 * REAL-STACK JOURNEYS: the session and trip journeys that the fake-IdP / fake-API specs
 * (session-lifecycle, session-401, qa-followup, trip-create-validation, trips, dashboard-trips)
 * can only imitate, run end to end through the BUILT FRONTEND against a real Keycloak 26.6.1
 * (realm applied by terraform/keycloak), the real Hono backend and a real Postgres. Nothing about
 * the identity provider or the API is stubbed; only third-party map tiles, fonts and weather are
 * (no internet needed, no load on volunteer-run servers).
 *
 * Same stack and same guard convention as registration-integration.spec.ts:
 *   scripts/ci/keycloak-flow.sh start + apply, then scripts/ci/registration-stack.sh start
 *   (frontend on http://localhost:5173/tplan/, backend at E2E_API_URL, Mailpit).
 * Chromium only: sign-up and sign-in use the CDP virtual authenticator (a passkey on the device).
 * CI_KEYCLOAK=1 / CI_BACKEND=1 turn every missing precondition into a failure; without them the
 * tests are fixme'd (nothing to run against). Realm settings are changed only by the journeys that
 * need them (token lifetime, refresh-token rotation), restored in a finally, which is why it must run
 * with --workers=1 (as CI does). The tests do NOT depend on each other (own user, own data), and the
 * file is deliberately not serial: after a failure the remaining journeys still run, so one red test
 * cannot hide the coverage of the others.
 *
 *   cd tests && set -a && . "$KC_WORK/e2e.env" && set +a && \
 *     CI_KEYCLOAK=1 CI_BACKEND=1 SKIP_REAL_AUTH=true PW_NO_WEBSERVER=1 \
 *     npx playwright test e2e/real-stack-journeys.spec.ts --project=chromium --workers=1
 *
 * Users: every test signs up its own account (uniqueEmail) and deletes it in a finally. Journey 1
 * goes through the real e-mail verification; the others mark the address verified in Keycloak
 * between the passkey step and the first token, so the verification screen (and its per-IP mail
 * budget, shared with registration-integration.spec.ts) is not spent on every test.
 */

const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const REALM = process.env.KEYCLOAK_REALM ?? 'japan-trip';
const MAILPIT_URL = process.env.MAILPIT_URL ?? 'http://localhost:8025';
const API_URL = process.env.E2E_API_URL ?? '';
const BACKEND_LOG = process.env.E2E_BACKEND_LOG ?? '';
const MASTER_PW_FILE = process.env.KC_MASTER_ADMIN_PASSWORD_FILE ?? '';
const REQUIRE_KC = process.env.CI_KEYCLOAK === '1';
const REQUIRE_BACKEND = process.env.CI_BACKEND === '1';
const HAS_ADMIN = !!process.env.KC_ADMIN_CLIENT_ID && !!process.env.KC_ADMIN_CLIENT_SECRET;
const DEFAULTS = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../config/deploy-defaults.json'), 'utf8')) as { pagesOrigin: string; appBasePath: string };
const TOKEN_URL = `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`;

test.describe.configure({ mode: 'default' });
// No service worker: it would answer API requests where Playwright's routing (the 4b header swap) cannot
// see them, and what it caches is not what these journeys are about (pwa.spec.ts / qa-sw.spec.ts cover it).
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });

// Short on purpose: the navbar of the 390 px phone variants has no room for a 45-character address
// (known layout issue, reported separately); this keeps the variants about what they test.
const uniqueEmail = (prefix: string) => `${prefix}-${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}@example.test`;

const VIEWPORTS = [
  { label: 'desktop', size: { width: 1280, height: 720 } },
  { label: 'phone 390', size: { width: 390, height: 844 } },
] as const;

const NOTICE = '#session-ended-notice';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function virtualAuthenticator(page: Page): Promise<CDPSession> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return cdp;
}

/** Newest 6-digit code mailed to `email` whose subject matches (polls Mailpit; no sleeps). */
async function mailedCode(page: Page, email: string, subject: RegExp): Promise<string> {
  let code = '';
  await expect
    .poll(async () => {
      const res = await page.request.get(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`);
      const list = (await res.json()) as { messages?: Array<{ ID: string; Subject: string }> };
      const hit = list.messages?.find((m) => subject.test(m.Subject));
      if (!hit) return '';
      const msg = (await (await page.request.get(`${MAILPIT_URL}/api/v1/message/${hit.ID}`)).json()) as { Text: string };
      code = msg.Text.match(/^(\d{6})$/m)?.[1] ?? '';
      return code;
    }, { message: `a code mailed to ${email}`, timeout: 20_000 })
    .toMatch(/^\d{6}$/);
  return code;
}

/** Landing -> Sign up -> registration form -> passkey enrolment -> back in the app. */
async function signUp(page: Page, email: string, beforePasskey?: () => Promise<void>): Promise<void> {
  await page.goto('');
  await signUpControl(page).click();
  await expect(page.locator('#kc-register-form')).toBeVisible();
  await page.locator('input[name="email"]').fill(email);
  await page.locator('#kc-register-form [type="submit"]').click();
  await expect(page.locator('#registerWebAuthn')).toBeVisible();
  await beforePasskey?.();
  await page.locator('#registerWebAuthn').click();
  await page.waitForURL(/\/tplan\/dashboard\.html/);
}

/**
 * Sign up with a passkey and land on the dashboard with a verified address. The address is marked
 * verified in Keycloak before the first token is issued (between the passkey step and the redirect
 * back), so the token already carries email_verified=true; journey 1 covers the real verification.
 */
async function signUpVerified(page: Page, email: string, kcAdmin: { setEmailVerified: (u: string, v: boolean) => Promise<void> }): Promise<void> {
  await signUp(page, email, () => kcAdmin.setEmailVerified(email, true));
  await expect(page.locator('#dashboard-greeting')).toContainText(/Hello|My Trips/);
  await expect(signedInMarker(page)).toBeVisible();
}

/** The newest Bearer token the page sent to the API (follows refreshes). */
function trackBearer(page: Page): { value: string } {
  const bearer = { value: '' };
  page.on('request', (r) => {
    const header = r.headers()['authorization'];
    if (header?.startsWith('Bearer ') && r.url().startsWith(`${API_URL}/`)) bearer.value = header.slice('Bearer '.length);
  });
  return bearer;
}

async function bearerOf(page: Page, bearer: { value: string }): Promise<string> {
  await expect.poll(() => bearer.value, { message: 'the app called the API with a token' }).not.toBe('');
  return bearer.value;
}

/** The `sub` claim of an access token (the user id the app keys per-device state by). */
const subOf = (token: string): string => (JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { sub: string }).sub;

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

interface Api<T = unknown> { success: boolean; data?: T; error?: string; code?: string; issues?: Array<{ path: string; message: string }> }

/** Top-level navigations of the page, as pathnames (and hosts when they are not the app's). */
function trackNavigations(page: Page): string[] {
  const urls: string[] = [];
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) urls.push(new URL(f.url()).pathname);
  });
  return urls;
}

const isAuthorizeNavigation = (r: Request) =>
  r.isNavigationRequest() && r.frame() === r.frame().page().mainFrame() && r.url().includes('/protocol/openid-connect/auth');

/** Counts top-level trips to Keycloak's authorize endpoint (a login redirect), whatever starts them. */
function trackLoginRedirects(page: Page): { count: number } {
  const seen = { count: 0 };
  page.on('request', (r) => {
    if (isAuthorizeNavigation(r)) seen.count += 1;
  });
  return seen;
}

/** The trip id in the current URL (?tripId=N); the page navigates away from the create response. */
const tripIdOf = (page: Page): number => Number(new URL(page.url()).searchParams.get('tripId'));

/**
 * Observation window instead of a blind sleep: `read()` returned the same value `rounds` times in a
 * row, 250 ms apart. Used to show that nothing (request, navigation) happens by itself after a state.
 */
async function stays(read: () => string, rounds = 12): Promise<void> {
  let last = read();
  let same = 0;
  await expect
    .poll(() => {
      const now = read();
      same = now === last ? same + 1 : 0;
      last = now;
      return same;
    }, { intervals: [250], timeout: 30_000 })
    .toBeGreaterThanOrEqual(rounds);
}

// -- realm settings (throwaway Keycloak only) --------------------------------

type RealmPatch = Record<string, number | boolean>;

async function masterToken(request: APIRequestContext): Promise<string> {
  const password = fs.readFileSync(MASTER_PW_FILE, 'utf8');
  const res = await request.post(`${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token`, {
    form: { grant_type: 'password', client_id: 'admin-cli', username: 'admin', password },
  });
  expect(res.ok(), 'master admin token').toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
}

/** Apply `patch` to the realm, run `body`, then put the previous values back (also on failure). */
async function withRealm(request: APIRequestContext, patch: RealmPatch, body: () => Promise<void>): Promise<void> {
  test.fixme(!MASTER_PW_FILE && !REQUIRE_KC, 'needs KC_MASTER_ADMIN_PASSWORD_FILE (throwaway Keycloak) to change realm settings');
  expect(MASTER_PW_FILE, 'KC_MASTER_ADMIN_PASSWORD_FILE').not.toBe('');
  const token = await masterToken(request);
  const url = `${KEYCLOAK_URL}/admin/realms/${REALM}`;
  const before = (await (await request.get(url, { headers: auth(token) })).json()) as RealmPatch;
  const previous = Object.fromEntries(Object.keys(patch).map((k) => [k, before[k]!]));
  const put = (data: RealmPatch) => request.put(url, { headers: auth(token), data });
  expect((await put(patch)).status()).toBe(204);
  try {
    await body();
  } finally {
    const restored = await put(previous);
    expect(restored.status(), 'realm settings restored').toBe(204);
  }
}

async function ssoSessions(kcAdmin: { getUserSessions: (u: string) => Promise<unknown[]> }, email: string): Promise<number> {
  return (await kcAdmin.getUserSessions(email)).length;
}

/** POST /api/trips with a bearer token; creates a trip to open pages on. */
async function createTripViaApi(request: APIRequestContext, token: string, name: string): Promise<number> {
  const res = await request.post(`${API_URL}/api/trips`, {
    headers: auth(token),
    data: { name, start_date: '2026-08-01', end_date: '2026-08-05', is_public: false },
  });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as Api<{ id: number }>).data!.id;
}

// ---------------------------------------------------------------------------

test.describe('Real-stack journeys (real Keycloak, backend, Postgres; built frontend)', () => {
  test.beforeEach(async ({ request, browserName, baseURL, page }) => {
    test.fixme(browserName !== 'chromium', 'CDP virtual authenticator is Chromium-only');
    const realm = await probe(request, `${KEYCLOAK_URL}/realms/${REALM}`);
    const health = API_URL ? await probe(request, `${API_URL}/api/health`) : null;
    const app = await probe(request, `${baseURL}dashboard.html`);
    const up = !!realm?.ok() && !!health?.ok() && !!app?.ok() && HAS_ADMIN;
    test.fixme(!up && !(REQUIRE_KC && REQUIRE_BACKEND), 'needs Keycloak, the backend (E2E_API_URL), KC_ADMIN_CLIENT_ID/SECRET and the built frontend on :5173 (scripts/ci/keycloak-flow.sh + registration-stack.sh)');
    expect(realm?.ok(), `realm ${REALM}: ${probeReport(`${KEYCLOAK_URL}/realms/${REALM}`)}`).toBe(true);
    expect(health?.ok(), `backend: ${API_URL ? probeReport(`${API_URL}/api/health`) : '(E2E_API_URL unset)'}`).toBe(true);
    expect(app?.ok(), `frontend: ${probeReport(`${baseURL}dashboard.html`)}`).toBe(true);
    expect(HAS_ADMIN, 'KC_ADMIN_CLIENT_ID/SECRET').toBe(true);
    expect(await app!.text(), 'frontend must be built with the Keycloak URL (Sign up is hidden otherwise)').toContain('data-signup');
    await stubMapThirdParty(page);
    await stubWidgetApis(page);
  });

  // ------------------------------------------------------------------------
  // 1. Sign-up with a passkey, real redirects, e-mail verification gate
  // ------------------------------------------------------------------------
  for (const vp of VIEWPORTS) {
    test(`1. sign up with a passkey (${vp.label}): real redirects, verification gate, /users/me created, dashboard authenticated`, async ({ page, kcAdmin }) => {
      const email = uniqueEmail('rs-signup');
      await page.setViewportSize(vp.size);
      const cdp = await virtualAuthenticator(page);
      const bearer = trackBearer(page);
      const statuses: Array<{ method: string; path: string; status: number }> = [];
      page.on('response', (r) => {
        if (r.url().startsWith(`${API_URL}/`)) statuses.push({ method: r.request().method(), path: new URL(r.url()).pathname, status: r.status() });
      });
      const hostsVisited = new Set<string>();
      page.on('framenavigated', (f) => { if (f === page.mainFrame()) hostsVisited.add(new URL(f.url()).host); });
      try {
        await signUp(page, email);
        // Real redirects: the app -> Keycloak (sign-up, passkey) -> the app, nothing stubbed in between.
        expect([...hostsVisited].sort()).toEqual([new URL(page.url()).host, new URL(KEYCLOAK_URL).host].sort());
        expect(await kcAdmin.credentialTypes(email)).toEqual(['webauthn-passwordless']);

        // The address is not verified yet: the API refuses with email_not_verified, the app shows the verify screen.
        await expect(page.getByRole('heading', { name: 'Verify your email' })).toBeVisible();
        expect(statuses.filter((s) => s.path === '/api/trips'), 'the app does not call the trips API while unverified').toEqual([]);
        const token = await bearerOf(page, bearer);
        const gated = await page.request.get(`${API_URL}/api/trips`, { headers: auth(token) });
        expect(gated.status()).toBe(403);
        expect(((await gated.json()) as Api).code).toBe('email_not_verified');

        // Verify with the mailed code: the gate opens, the dashboard loads trips.
        await page.keyboard.type(await mailedCode(page, email, /confirm|confirmar/i));
        await expect(page.getByRole('heading', { name: 'Verify your email' })).toBeHidden();
        await expect(page.locator('#dashboard-greeting')).toContainText(/Hello|My Trips/);
        await expect(signedInMarker(page)).toBeVisible();
        if (vp.label === 'phone 390') await expectNoSideScroll(page, test.info(), 'sign-up page');
        await expect.poll(() => statuses.some((s) => s.method === 'GET' && s.path === '/api/trips' && s.status === 200)).toBe(true);
        await expect(page.getByRole('dialog')).toHaveCount(0);

        // The backend created the account behind the token, with the address Keycloak vouches for.
        const me = await page.request.get(`${API_URL}/api/users/me`, { headers: auth(await bearerOf(page, bearer)) });
        expect(me.status()).toBe(200);
        const body = (await me.json()) as Api<{ id: number; email: string }>;
        expect(body.success).toBe(true);
        expect(body.data!.email).toBe(email);
        expect(body.data!.id).toBeGreaterThan(0);
        // A Keycloak SSO session exists for the user.
        expect(await ssoSessions(kcAdmin, email)).toBeGreaterThanOrEqual(1);
      } finally {
        await cdp.detach().catch(() => {});
        await kcAdmin.deleteUser(email);
      }
    });
  }

  // ------------------------------------------------------------------------
  // 2. Create trips (dashboard modal + guided editor) against the real API
  // ------------------------------------------------------------------------
  /** Guided editor, "Route" step: a city from a pasted Google Maps link, then one place in it. */
  async function addCityAndPlace(page: Page, tripId: number, city: { link: string; name: string }, place: { link: string; name: string }, sideScroll = false): Promise<void> {
    // Phone: after every step the page must not scroll sideways (the report names the culprit; see fixtures/sideScroll.ts).
    const check = async (step: string): Promise<void> => {
      if (sideScroll) await expectNoSideScroll(page, test.info(), `editor: ${step}`);
    };
    await page.goto(`trip-edit.html?tripId=${tripId}#route`);
    await expect(page.locator('#dest-search')).toBeVisible();
    await check('Route step, empty trip');
    if (sideScroll) {
      // The map is created while the trip is empty; the city and place added next move it (fitBounds).
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()); // close the keyboard: the Plan/Map switch hides while a field has focus
      await page.locator('#te-tab-preview').click();
      await expect(page.locator('#map.leaflet-container')).toBeVisible();
      await settleMap(page);
      await check('empty map preview');
      await page.locator('#te-tab-plan').click();
      await expect(page.locator('#dest-search')).toBeVisible();
    }
    await page.locator('#dest-search').fill(city.link);
    const destCreated = page.waitForResponse((r) => r.url().includes('/destinations') && r.request().method() === 'POST');
    await page.locator('#dest-search-list .place-option').first().click();
    await confirmDestDates(page);
    expect((await destCreated).status()).toBe(201);
    await expect(page.locator('.te-dest-open').first()).toBeVisible();
    await check('city added');
    await page.locator('.te-dest-open').first().click();
    await expect(page.locator('#act-search')).toBeVisible();
    await page.locator('#act-search').fill(place.link);
    const dayCreated = page.waitForResponse((r) => /\/days$/.test(r.url()) && r.request().method() === 'POST');
    const activityCreated = page.waitForResponse((r) => r.url().includes('/activities') && r.request().method() === 'POST');
    await page.locator('#act-search-list .place-option').first().click();
    expect((await dayCreated).status()).toBe(201);
    expect((await activityCreated).status()).toBe(201);
    await expect(page.locator('#save-status')).toHaveAttribute('data-state', 'saved');
    await check('place added');
    if (sideScroll) {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()); // close the keyboard: the Plan/Map switch hides while a field has focus
      await page.locator('#te-tab-preview').click();
      await expect(page.locator('#map.leaflet-container')).toBeVisible();
      await settleMap(page);
      await check('map preview');
      await page.locator('#te-tab-plan').click();
      await expect(page.locator('#act-search')).toBeVisible();
      await check('back on the Route step');
      // Rotate to a wide window and back with the map open: Leaflet re-measures the container.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()); // close the keyboard: the Plan/Map switch hides while a field has focus
      await page.locator('#te-tab-preview').click();
      await settleMap(page);
      const size = page.viewportSize()!;
      await page.setViewportSize({ width: 1280, height: 720 });
      await settleMap(page);
      await page.setViewportSize(size);
      await settleMap(page);
      await check('map preview after resize 1280 and back');
    }
  }

  const TOKYO = { name: 'Tokyo', link: 'https://www.google.com/maps/place/Tokyo/@35.6762,139.6503,13z' };
  const SENSOJI = { name: 'Senso-ji Temple', link: 'https://www.google.com/maps/place/Senso-ji+Temple/@35.7148,139.7967,17z' };
  const KYOTO = { name: 'Kyoto', link: 'https://www.google.com/maps/place/Kyoto/@35.0116,135.7681,13z' };
  const FUSHIMI = { name: 'Fushimi Inari Taisha', link: 'https://www.google.com/maps/place/Fushimi+Inari+Taisha/@34.9671,135.7727,17z' };

  for (const vp of VIEWPORTS) {
    test(`2. create trips through the dashboard modal and the guided editor (${vp.label}): view page, reload keeps the session, API persists`, async ({ page, kcAdmin, request }) => {
      const email = uniqueEmail('rs-trip');
      await page.setViewportSize(vp.size);
      const cdp = await virtualAuthenticator(page);
      const bearer = trackBearer(page);
      const loginRedirects = trackLoginRedirects(page);
      try {
        await signUpVerified(page, email, kcAdmin);

        // A: dashboard modal -> real POST /api/trips -> guided editor.
        await page.locator('#empty-state-create-btn').click(); // a new account has no trips: the one create action is inside the empty state
        await expect(page.locator('#create-trip-overlay')).toBeVisible();
        await page.locator('#trip-name').fill('Real stack: modal');
        await page.getByRole('button', { name: 'Pick dates' }).click();
        await page.locator('#trip-start').fill('2026-08-01');
        await page.locator('#trip-end').fill('2026-08-15');
        const created = page.waitForResponse((r) => r.url() === `${API_URL}/api/trips` && r.request().method() === 'POST');
        await page.locator('#create-trip-form [type="submit"]').click();
        expect((await created).status()).toBe(201);
        await page.waitForURL(/\/trip-edit\.html\?tripId=\d+/);
        const tripA = tripIdOf(page);
        await addCityAndPlace(page, tripA, TOKYO, SENSOJI, vp.label === 'phone 390');

        // B: the guided editor's own "new trip" form (metadata step).
        await page.goto('trip-edit.html?new=1');
        await expect(page.locator('#metadata-form')).toBeVisible();
        await page.locator('#trip-name').fill('Real stack: editor');
        await page.locator('#trip-start-date').fill('2026-09-01');
        await page.locator('#trip-end-date').fill('2026-09-09');
        const createdB = page.waitForResponse((r) => r.url() === `${API_URL}/api/trips` && r.request().method() === 'POST');
        await page.locator('#metadata-save-btn').click();
        expect((await createdB).status()).toBe(201);
        await expect(page).toHaveURL(/tripId=\d+/);
        const tripB = tripIdOf(page);
        expect(tripB).not.toBe(tripA);
        await addCityAndPlace(page, tripB, KYOTO, FUSHIMI, vp.label === 'phone 390');

        // View page of A: the map and the place are rendered from the saved data.
        await page.goto(`trip.html?tripId=${tripA}`);
        await expect(page.locator('.leaflet-container')).toBeVisible();
        await expect(page.locator('.leaflet-marker-pane .custom-marker, .leaflet-marker-pane .numbered-marker').first()).toBeVisible();
        if (vp.label === 'phone 390') await expectNoSideScroll(page, test.info(), 'trip view page');

        // Reload: the session survives (silent SSO, no trip to Keycloak's login page) and the page renders again.
        const redirectsBefore = loginRedirects.count;
        await page.reload();
        await expect(signedInMarker(page)).toBeVisible();
        await expect(page.locator('.leaflet-container')).toBeVisible();
        expect(loginRedirects.count).toBe(redirectsBefore);
        await expect(page.locator(NOTICE)).toHaveCount(0);

        // Persistence, read back from the real API with the user's own token.
        const token = await bearerOf(page, bearer);
        const list = (await (await request.get(`${API_URL}/api/trips`, { headers: auth(token) })).json()) as Api<Array<{ id: number; name: string; start_date: string; end_date: string }>>;
        expect(list.data!.map((t) => [t.id, t.name, t.start_date.slice(0, 10), t.end_date.slice(0, 10)]).sort()).toEqual([
          [tripA, 'Real stack: modal', '2026-08-01', '2026-08-15'],
          [tripB, 'Real stack: editor', '2026-09-01', '2026-09-09'],
        ].sort());
        for (const [id, city, place] of [[tripA, TOKYO.name, SENSOJI.name], [tripB, KYOTO.name, FUSHIMI.name]] as const) {
          const dests = (await (await request.get(`${API_URL}/api/trips/${id}/destinations`, { headers: auth(token) })).json()) as Api<Array<{ id: number; city_name: string }>>;
          expect(dests.data!.map((d) => d.city_name)).toEqual([expect.stringContaining(city)]);
          const days = (await (await request.get(`${API_URL}/api/trips/${id}/destinations/${dests.data![0]!.id}/days`, { headers: auth(token) })).json()) as Api<Array<{ id: number }>>;
          expect(days.data).toHaveLength(1);
          const acts = (await (await request.get(`${API_URL}/api/trips/${id}/destinations/${dests.data![0]!.id}/days/${days.data![0]!.id}/activities`, { headers: auth(token) })).json()) as Api<Array<{ name: string }>>;
          expect(acts.data!.map((a) => a.name)).toEqual([expect.stringContaining(place.split(' ')[0]!)]);
        }
      } finally {
        await cdp.detach().catch(() => {});
        await kcAdmin.deleteUser(email);
      }
    });
  }

  // ------------------------------------------------------------------------
  // 3. Validation against the real API
  // ------------------------------------------------------------------------
  test('3. validation: a 5-digit year and end-before-start are blocked in the browser; the real API answers 422 with issues (and logs them)', async ({ page, kcAdmin, request }) => {
    const email = uniqueEmail('rs-valid');
    const cdp = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    const tripPosts: string[] = [];
    page.on('request', (r) => { if (r.method() === 'POST' && r.url() === `${API_URL}/api/trips`) tripPosts.push(r.url()); });
    try {
      await signUpVerified(page, email, kcAdmin);

      // Dashboard modal.
      await page.locator('#empty-state-create-btn').click(); // a new account has no trips: the one create action is inside the empty state
      await expect(page.locator('#create-trip-overlay')).toBeVisible();
      await page.locator('#trip-name').fill('Japan 2027');
      await page.getByRole('button', { name: 'Pick dates' }).click();
      await page.locator('#trip-start').fill('20260-10-13');
      await page.locator('#create-trip-form [type="submit"]').click();
      await expect(page.locator('#trip-start')).toHaveAttribute('aria-invalid', 'true');
      await expect(page.locator('#trip-start-error')).toContainText('four digits');
      await page.locator('#trip-start').fill('2026-10-13');
      await page.locator('#trip-end').fill('2026-10-01');
      await page.locator('#create-trip-form [type="submit"]').click();
      await expect(page.locator('#trip-end-error')).toContainText('cannot end before it starts');
      await expect(page.locator('#trip-name')).toHaveValue('Japan 2027');

      // Guided editor's create form.
      await page.goto('trip-edit.html?new=1');
      await expect(page.locator('#metadata-form')).toBeVisible();
      await page.locator('#trip-name').fill('Japan 2027');
      await page.locator('#trip-start-date').fill('20260-10-13');
      await page.locator('#metadata-save-btn').click();
      await expect(page.locator('#trip-start-date')).toHaveAttribute('aria-invalid', 'true');
      await expect(page.locator('#trip-start-date-error')).toContainText('four digits');
      await page.locator('#trip-start-date').fill('2026-10-13');
      await page.locator('#trip-end-date').fill('2026-10-01');
      await page.locator('#metadata-save-btn').click();
      await expect(page.locator('#trip-end-date-error')).toContainText('cannot end before it starts');
      await stays(() => String(tripPosts.length), 4);
      expect(tripPosts, 'nothing invalid reached the API').toEqual([]);

      // The same payloads sent straight to the real API: 422 with a flat issues list, nothing stored.
      const headers = auth(await bearerOf(page, bearer));
      const fiveDigitYear = await request.post(`${API_URL}/api/trips`, { headers, data: { name: 'Japan 2027', start_date: '20260-10-13' } });
      expect(fiveDigitYear.status()).toBe(422);
      const body = (await fiveDigitYear.json()) as Api;
      expect(body).toMatchObject({ success: false, code: 'validation_error' });
      expect(body.issues!.map((i) => i.path)).toContain('start_date');
      // FP-15: each issue may also carry a machine code and its params, which the frontend translates.
      for (const issue of body.issues!) expect(issue).toMatchObject({ path: expect.any(String), message: expect.any(String) });

      const endBeforeStart = await request.post(`${API_URL}/api/trips`, { headers, data: { name: 'Japan 2027', start_date: '2026-10-13', end_date: '2026-10-01' } });
      expect(endBeforeStart.status()).toBe(422);
      expect(((await endBeforeStart.json()) as Api).issues!.map((i) => i.path)).toContain('end_date');

      // No token at all: the real API refuses with 401, not 422.
      expect((await request.post(`${API_URL}/api/trips`, { data: { name: 'x' } })).status()).toBe(401);

      const list = (await (await request.get(`${API_URL}/api/trips`, { headers })).json()) as Api<unknown[]>;
      expect(list.data, 'no trip was stored').toEqual([]);

      // The backend's access log says WHY (paths and messages only, never the typed values).
      test.fixme(!BACKEND_LOG && !REQUIRE_BACKEND, 'needs E2E_BACKEND_LOG (the backend log of scripts/ci/registration-stack.sh)');
      expect(BACKEND_LOG, 'E2E_BACKEND_LOG').not.toBe('');
      const requestId = fiveDigitYear.headers()['x-request-id']!;
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
      const logLine = () => fs.readFileSync(BACKEND_LOG, 'utf8').split('\n').find((l) => l.includes(requestId));
      await expect
        .poll(() => {
          const line = logLine();
          return line ? (JSON.parse(line) as { status: number; validation_issues?: Array<{ path: string }> }) : null;
        }, { message: `access-log line of request ${requestId}` })
        .toMatchObject({ status: 422, validation_issues: expect.arrayContaining([expect.objectContaining({ path: 'start_date' })]) });
      expect(logLine()).not.toContain('20260-10-13');
      expect(logLine()).not.toContain(email);
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 4. The session ends for real
  // ------------------------------------------------------------------------
  for (const vp of VIEWPORTS) {
    test(`4. SSO session removed in Keycloak (${vp.label}): "session ended" notice, no redirect loop, Sign in returns to the same page`, async ({ page, kcAdmin, request }) => {
      const email = uniqueEmail('rs-ended');
      await page.setViewportSize(vp.size);
      const cdp = await virtualAuthenticator(page);
      const bearer = trackBearer(page);
      const loginRedirects = trackLoginRedirects(page);
      const visited = trackNavigations(page);
      // Short-lived access tokens (set before the sign-in, so this user's tokens carry it): the refresh
      // that finds the session gone happens within seconds instead of minutes.
      await withRealm(request, { accessTokenLifespan: 15 }, async () => {
        try {
          await signUpVerified(page, email, kcAdmin);
          const tripId = await createTripViaApi(request, await bearerOf(page, bearer), 'Real stack: session');
          await page.goto(`trip.html?tripId=${tripId}`);
          await expect(signedInMarker(page)).toBeVisible();
          await expect(page.locator('#trip-title')).toHaveText('Real stack: session');
          await expect(page.locator(NOTICE)).toHaveCount(0);
          expect(await ssoSessions(kcAdmin, email)).toBeGreaterThanOrEqual(1);
          const authorizeBefore = loginRedirects.count;
          const navigationsBefore = visited.length;

          // Admin action: remove the user's sessions in Keycloak (the admin console's "Sign out" / logout elsewhere).
          await kcAdmin.logoutUser(email);
          await expect.poll(() => ssoSessions(kcAdmin, email), { message: 'no SSO session left in Keycloak' }).toBe(0);

          // The access token runs out, the app's refresh is refused (invalid_grant): notice, same page.
          const notice = page.locator(NOTICE);
          await expect(notice).toBeVisible({ timeout: 45_000 });
          await expect(notice).toContainText('Your session ended. Sign in to continue.');
          await expect(signInControl(page)).toBeVisible();
          await expect(signedInMarker(page)).toBeHidden();
          expect(new URL(page.url()).pathname).toBe('/tplan/trip.html');
          await expect(page.locator('#trip-title')).toHaveText('Real stack: session'); // the page is not torn down

          // No redirect, no loop: nothing navigated and no login was started, however long we wait for it.
          await stays(() => `${loginRedirects.count}/${visited.length}`);
          expect(loginRedirects.count).toBe(authorizeBefore);
          expect(visited.length).toBe(navigationsBefore);
          // Where the bottom bar shows (the phone), the notice has no Sign in of its own: the bar's item is the one.
          const signIn = vp.label === 'phone 390' ? signInControl(page) : notice.getByRole('button', { name: 'Sign in' });
          expect((await signIn.boundingBox())!.height).toBeGreaterThanOrEqual(44);
          if (vp.label === 'phone 390') await expectNoSideScroll(page, test.info(), 'session-ended page');

          // Sign in is the user's choice: through Keycloak (passkey, no username typed), back to the same page and query.
          const authorize = page.waitForRequest(isAuthorizeNavigation);
          await signIn.click();
          const redirectUri = new URL(new URL((await authorize).url()).searchParams.get('redirect_uri')!);
          expect(['/tplan/dashboard.html', '/tplan/profile.html', '/tplan/index.html', '/tplan/trip.html', '/tplan/trip-edit.html']).toContain(redirectUri.pathname);
          await page.waitForURL(new RegExp(`/tplan/trip\\.html\\?tripId=${tripId}(#.*)?$`));
          await expect(signedInMarker(page)).toBeVisible();
          await expect(page.locator(NOTICE)).toHaveCount(0);
          await expect(page.locator('#trip-title')).toHaveText('Real stack: session');
          expect(loginRedirects.count).toBe(authorizeBefore + 1);
          expect(await ssoSessions(kcAdmin, email)).toBeGreaterThanOrEqual(1);
        } finally {
          await cdp.detach().catch(() => {});
          await kcAdmin.deleteUser(email);
        }
      });
    });
  }

  test('4b. a real API 401 (the backend refuses the token while Keycloak still has the session): notice, one revalidation, never an automatic redirect', async ({ page, kcAdmin }) => {
    const email = uniqueEmail('rs-401');
    const cdp = await virtualAuthenticator(page);
    const loginRedirects = trackLoginRedirects(page);
    const visited = trackNavigations(page);
    const bearer = trackBearer(page);
    const refreshes: number[] = [];
    page.on('response', (r) => {
      if (r.url() === TOKEN_URL && r.request().postData()?.includes('grant_type=refresh_token')) refreshes.push(r.status());
    });
    try {
      await signUpVerified(page, email, kcAdmin);
      // A returning user's device: the once-per-device passkey nudge (which redirects to Keycloak by design
      // when /users/me cannot be read) already ran, as the fake-IdP specs assume too (pnk_<sub> cookie).
      await page.context().addCookies([{ name: `pnk_${subOf(await bearerOf(page, bearer))}`, value: '1', url: page.url() }]);
      // The sign-up dashboard may still be starting requests of its own ("Shared with me" waits for the first
      // frame, the trips answer may still be on its way): let it go quiet first, so none of its traffic can be
      // mistaken for the reloaded page's. Without this, a slow host showed 10 calls where the page makes 7.
      await page.waitForLoadState('networkidle');
      // From now on every API request carries a token the real backend rejects (bad signature).
      const apiCalls: Array<{ method: string; path: string; status: number; atMs: number }> = [];
      // Only requests sent by the reloaded document count: from the moment its navigation request starts. A call
      // that was already in flight (sent with the good token before the route existed) would otherwise show up as a 200.
      let countingFrom = 0;
      page.on('request', (r) => {
        if (countingFrom === 0 && r.isNavigationRequest() && r.frame() === page.mainFrame()) countingFrom = Date.now();
      });
      const swapped = new Set<unknown>();
      await page.route(`${API_URL}/api/**`, (route) => {
        const req = route.request();
        if (req.method() === 'OPTIONS') return route.fallback();
        if (countingFrom > 0) swapped.add(req);
        return route.continue({ headers: { ...req.headers(), authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.e30.AAAA' } });
      });
      page.on('response', (r) => {
        if (swapped.has(r.request()) && r.url().startsWith(`${API_URL}/api/`) && r.request().method() !== 'OPTIONS') apiCalls.push({ method: r.request().method(), path: new URL(r.url()).pathname, status: r.status(), atMs: Date.now() - countingFrom });
      });
      await page.reload();
      const notice = page.locator(NOTICE);
      await expect(notice).toBeVisible({ timeout: 20_000 });
      await expect(notice).toContainText('Your session ended. Sign in to continue.');
      const authorizeBefore = loginRedirects.count;
      await stays(() => `${apiCalls.length}/${loginRedirects.count}/${visited.length}`);
      expect(new URL(page.url()).pathname).toBe('/tplan/dashboard.html');
      expect(loginRedirects.count).toBe(authorizeBefore);
      expect(visited.at(-1)).toBe('/tplan/dashboard.html');

      // The real 401s, and the app revalidated with Keycloak (a forced refresh that succeeded) before giving up.
      expect(apiCalls.length).toBeGreaterThanOrEqual(2);
      expect(apiCalls.every((c) => c.status === 401), JSON.stringify(apiCalls)).toBe(true);
      expect(refreshes.length).toBeGreaterThanOrEqual(1);
      expect(refreshes.every((status) => status === 200)).toBe(true);
      // Bounded: no retry storm. Waiting changes nothing (the stays() window above saw the count stand still).
      // The page's own rule (api/client.ts request()): a refused request is revalidated once and retried once, and
      // after a retry that is refused too the page stops retrying (rejectionPersists), so no request is attempted more
      // than twice and every other request is attempted once. The bound is derived from that rule, not from a count of
      // today's requests: a page that adds an endpoint does not break it, a retry loop does. A listing of every call
      // and its offset from the reload goes in the message, so a failure explains itself.
      const attempts = new Map<string, number>();
      for (const c of apiCalls) attempts.set(`${c.method} ${c.path}`, (attempts.get(`${c.method} ${c.path}`) ?? 0) + 1);
      const timeline = apiCalls.map((c) => `+${c.atMs}ms ${c.method} ${c.path} ${c.status}`).join(' | ');
      expect(Math.max(...attempts.values()), `a request was attempted more than twice (first try + one retry). Calls: ${timeline}`).toBeLessThanOrEqual(2);
      expect(apiCalls.length, `more than two attempts per distinct request (${attempts.size} requests). Calls: ${timeline}`).toBeLessThanOrEqual(2 * attempts.size);
      // Keycloak never ended the session; only the backend refused the token.
      expect(await ssoSessions(kcAdmin, email)).toBeGreaterThanOrEqual(1);

      // Sign in (explicit) with a sound token goes through Keycloak and works again.
      await page.unroute(`${API_URL}/api/**`);
      const authorize = page.waitForRequest(isAuthorizeNavigation);
      await notice.getByRole('button', { name: 'Sign in' }).click();
      await authorize;
      await page.waitForURL(/\/tplan\/dashboard\.html/);
      await expect(page.locator('#dashboard-greeting')).toContainText(/Hello|My Trips/);
      await expect(page.locator(NOTICE)).toHaveCount(0);
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 5. Logout
  // ------------------------------------------------------------------------
  test('5. logout ends the SSO session in Keycloak, lands on the app index without a confirmation page, and a second tab goes anonymous', async ({ page, context, kcAdmin }) => {
    const email = uniqueEmail('rs-logout');
    const cdp = await virtualAuthenticator(page);
    const logoutResponses: Array<{ status: number; type: string }> = [];
    page.on('response', (r) => {
      if (r.url().includes('/protocol/openid-connect/logout') && r.request().isNavigationRequest()) {
        logoutResponses.push({ status: r.status(), type: r.headers()['content-type'] ?? '' });
      }
    });
    try {
      await signUpVerified(page, email, kcAdmin);

      // A second tab of the same browser: same SSO cookie, so it signs in silently.
      const second = await context.newPage();
      const secondLogins = trackLoginRedirects(second);
      await second.goto('dashboard.html');
      await expect(signedInMarker(second)).toBeVisible();
      expect(await ssoSessions(kcAdmin, email)).toBeGreaterThanOrEqual(1);

      // Per-account browser state (SESS-AUDIT-09): whatever the app wrote for this account, plus keys an
      // earlier account on this browser left, must be gone after sign-out; the theme stays.
      await page.evaluate(() => {
        localStorage.setItem('travelmap.passkeyCampaign.another-account', '{}');
        localStorage.setItem('travelmap.emailVerified.another-account', '1');
        localStorage.setItem('theme', 'dark');
      });
      const accountKeys = () =>
        page.evaluate(() => Object.keys(localStorage).filter((k) => /^travelmap\.(passkeyCampaign|emailVerified|cooldown\.email-verify)\./.test(k)));
      expect((await accountKeys()).length, 'seeded keys are present before sign-out').toBeGreaterThanOrEqual(2);

      // Sign out in the first tab: Keycloak's end_session redirects straight back (no "Logging out" page).
      await page.locator('travel-nav').getByRole('button', { name: 'Sign out' }).click();
      await page.waitForURL(/\/tplan\/index\.html/);
      await expect(signInControl(page)).toBeVisible();
      await expect(signedInMarker(page)).toBeHidden();
      expect(await accountKeys(), 'account keys left in localStorage after sign-out').toEqual([]);
      expect(await page.evaluate(() => localStorage.getItem('theme'))).toBe('dark');
      expect(logoutResponses, 'one end_session call, answered by a redirect and never by a page').toEqual([expect.objectContaining({ status: 302 })]);
      await expect(page.locator('#kc-logout')).toHaveCount(0);
      await expect.poll(() => ssoSessions(kcAdmin, email), { message: 'SSO sessions left in Keycloak' }).toBe(0);
      expect((await context.cookies(KEYCLOAK_URL)).map((c) => c.name)).not.toContain('KEYCLOAK_IDENTITY');

      // Cross-tab sync: the other tab learns it is signed out (signal -> refresh refused), without any redirect.
      await expect(signInControl(second)).toBeVisible();
      await expect(signedInMarker(second)).toBeHidden();
      expect(secondLogins.count).toBe(0);
      expect(new URL(second.url()).pathname).toBe('/tplan/dashboard.html');

      // A reload of the first tab stays signed out: no hidden session came back.
      await page.reload();
      await expect(signInControl(page)).toBeVisible();
      expect(await ssoSessions(kcAdmin, email)).toBe(0);
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 6. Sign in with the passkey on return; the "already signed in" page
  // ------------------------------------------------------------------------
  test('6. returning user: passkey-first sign-in with no username typed; "already signed in" page offers Continue / Sign out', async ({ page, context, kcAdmin }) => {
    const email = uniqueEmail('rs-return');
    const cdp = await virtualAuthenticator(page);
    const keycloakPosts: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().includes('/login-actions/')) keycloakPosts.push(r.postData() ?? '');
    });
    try {
      await signUpVerified(page, email, kcAdmin);
      await page.locator('travel-nav').getByRole('button', { name: 'Sign out' }).click();
      await page.waitForURL(/\/tplan\/index\.html/);
      await expect.poll(() => ssoSessions(kcAdmin, email)).toBe(0);

      // Sign in again: Keycloak asks the authenticator by itself (this browser has used a passkey here).
      keycloakPosts.length = 0;
      await signInControl(page).click();
      await page.waitForURL(/\/tplan\/(dashboard|index)\.html/);
      await expect(signedInMarker(page)).toBeVisible();
      expect(keycloakPosts, 'one posted assertion').toHaveLength(1);
      expect(keycloakPosts[0]).toContain('credentialId=');
      expect(keycloakPosts[0], 'no username was typed').not.toContain('username=');
      expect(await ssoSessions(kcAdmin, email)).toBeGreaterThanOrEqual(1);

      // A stale Keycloak tab (login-actions/restart) while the session is alive: a friendly page, not a dead end.
      const restart = `${KEYCLOAK_URL}/realms/${REALM}/login-actions/restart?skip_logout=false`;
      const response = await page.goto(restart);
      expect(response!.status()).toBe(400);
      await expect(page.locator('h1')).toHaveText("You're already signed in");
      await expect(page.locator('main')).not.toContainText('You are already logged in');
      await expect(page.locator('#jp-already-continue')).toHaveText(/^Continue to (Japan Trip|TPlan)$/);
      await expect(page.locator('#jp-already-signout')).toHaveText('Sign out');
      for (const id of ['#jp-already-continue', '#jp-already-signout']) {
        expect((await page.locator(id).boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      // The realm theme (not Keycloak's default): its stylesheet is loaded and the card is laid out.
      await expect(page.locator('main.jp-card')).toBeVisible();
      expect(await page.locator('link[rel="stylesheet"]').evaluateAll((ls) => ls.map((l) => (l as HTMLLinkElement).href))).toEqual(
        expect.arrayContaining([expect.stringMatching(/\/login\/japan-trip(-v\d+)?\/css\/login\.css/)]), // the active theme (v1, v2 or v3)
      );
      // Continue leads to the app's own address (client-less page: the theme's configured app URL).
      const continueHref = await page.locator('#jp-already-continue').getAttribute('href');
      expect(continueHref).toBe(`${DEFAULTS.pagesOrigin.replace(/\/+$/, '')}/${DEFAULTS.appBasePath.replace(/^\/+/, '')}`);
      await context.route(`${new URL(continueHref!).origin}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p id="app">app</p>' }));
      await page.locator('#jp-already-continue').click();
      await page.waitForURL(`${continueHref}**`);

      // Sign out from that page: Keycloak asks once, then the session is gone.
      await page.goto(restart);
      await page.locator('#jp-already-signout').click();
      await expect(page.locator('h1')).toHaveText('Logging out');
      await page.locator('#kc-logout').click();
      await expect(page.locator('h1')).toHaveText('You are logged out');
      await expect.poll(() => ssoSessions(kcAdmin, email)).toBe(0);
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 7. Refresh-token rotation
  // ------------------------------------------------------------------------
  test('7. refresh-token rotation (revoke_refresh_token, strict): sequential refreshes work with a new token each time; a replayed old token is refused, revokes the chain, and the app shows the notice', async ({ page, kcAdmin, request }) => {
    const email = uniqueEmail('rs-rotate');
    const cdp = await virtualAuthenticator(page);
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    /** Refresh tokens the app presented, in order, and the ones Keycloak answered with. */
    const presented: string[] = [];
    const issued: string[] = [];
    const statuses: number[] = [];
    let hold = false;
    // The app's own refreshes pass through untouched (and are recorded); `hold` makes them fail on the network
    // (the app keeps its session and retries later), so the test can use the tokens itself without racing it.
    await page.route(TOKEN_URL, async (route) => {
      const form = new URLSearchParams(route.request().postData() ?? '');
      if (form.get('grant_type') !== 'refresh_token') return route.fallback();
      if (hold) return route.abort('connectionfailed');
      const res = await route.fetch();
      presented.push(form.get('refresh_token') ?? '');
      statuses.push(res.status());
      if (res.status() === 200) issued.push(((await res.json()) as { refresh_token: string }).refresh_token);
      return route.fulfill({ response: res });
    });
    // Rotation on, no tolerated reuse; short access tokens so the app refreshes by itself every few seconds.
    await withRealm(request, { revokeRefreshToken: true, refreshTokenMaxReuse: 0, accessTokenLifespan: 12 }, async () => {
      try {
        await signUpVerified(page, email, kcAdmin);
        const loginRedirects = trackLoginRedirects(page);
        const authorizeBefore = loginRedirects.count;

        // Two refreshes in a row, each answered 200 and each presenting the refresh token the previous one issued.
        await expect.poll(() => issued.length, { message: 'two refreshes by the app', timeout: 60_000 }).toBeGreaterThanOrEqual(2);
        hold = true;
        const n = issued.length;
        expect(statuses.every((st) => st === 200)).toBe(true);
        expect(presented[1], 'the second refresh presented the token the first one issued').toBe(issued[0]);
        expect(new Set([...presented, ...issued]).size, 'a new refresh token every time').toBe(n + 1);
        const refresh = (token: string) => request.post(TOKEN_URL, { form: { grant_type: 'refresh_token', client_id: 'japan-trip-frontend', refresh_token: token } });

        // Replay of the refresh token the app used last, as a thief holding a stale copy would: refused.
        const replay = await refresh(presented[n - 1]!);
        expect(replay.status()).toBe(400);
        expect(((await replay.json()) as { error: string }).error).toBe('invalid_grant');
        // Reuse detection revokes the whole chain: even the token the app currently holds no longer refreshes.
        expect((await refresh(issued[n - 1]!)).status()).toBe(400);

        // The app's next refresh (its access token runs out within seconds) is refused: notice, no redirect, no crash.
        hold = false;
        const notice = page.locator(NOTICE);
        await expect(notice).toBeVisible({ timeout: 45_000 });
        await expect(notice).toContainText('Your session ended. Sign in to continue.');
        await expect(signInControl(page)).toBeVisible();
        await stays(() => `${loginRedirects.count}/${presented.length}`);
        expect(loginRedirects.count, 'no automatic login').toBe(authorizeBefore);
        expect(statuses.at(-1), 'the app was refused by Keycloak, not by a network failure').toBe(400);
        expect(pageErrors, 'the page did not throw').toEqual([]);
      } finally {
        await cdp.detach().catch(() => {});
        await kcAdmin.deleteUser(email);
      }
    });
  });
});
