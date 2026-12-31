import { expect, request as pwRequest, test } from '@playwright/test';
import { probe, probeReport } from './probe';
import type { APIRequestContext, APIResponse, Browser, BrowserContext, CDPSession, Page, Request } from '@playwright/test';
import fs from 'node:fs';
import crypto from 'node:crypto';

/**
 * Shared helpers of the REAL-STACK session specs (real-stack-sessions / -account / -trips): the built
 * frontend on :5173 against the real Keycloak 26.6.1, the real Hono backend and a real Postgres, set up
 * by scripts/ci/keycloak-flow.sh + registration-stack.sh in CI and by scripts/ci/local-real-stack.sh
 * on a machine without Docker. Nothing about the IdP or the API is stubbed; only third-party map
 * tiles, fonts and weather are (see stubMapThirdParty).
 *
 * Owner's principle (docs/design/REAL-STACK-COVERAGE.md): tests run against an instance of the REAL
 * application, with backend, Keycloak, frontend and everything; Keycloak's admin API produces the
 * session states (end a session, disable or delete the user, shorten token lifetimes) that cannot be
 * waited for. The same helpers live inline in real-stack-journeys.spec.ts (kept as it was).
 */

export const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
export const REALM = process.env.KEYCLOAK_REALM ?? 'japan-trip';
export const MAILPIT_URL = process.env.MAILPIT_URL ?? 'http://localhost:8025';
export const API_URL = process.env.E2E_API_URL ?? '';
export const MASTER_PW_FILE = process.env.KC_MASTER_ADMIN_PASSWORD_FILE ?? '';
export const REQUIRE_KC = process.env.CI_KEYCLOAK === '1';
export const REQUIRE_BACKEND = process.env.CI_BACKEND === '1';
export const HAS_ADMIN = !!process.env.KC_ADMIN_CLIENT_ID && !!process.env.KC_ADMIN_CLIENT_SECRET;
export const TOKEN_URL = `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`;
export const OIDC_AUTH = `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/auth`;
export const ADMIN_URL = `${KEYCLOAK_URL}/admin/realms/${REALM}`;
export const NOTICE = '#session-ended-notice';
/** Throwaway password satisfying the realm policy (length 8, upper case, digit, special). */
export const PASSWORD = 'Real-Stack-Pw-1!';

/** Every address handed out here is deleted from Keycloak by cleanupRealStack(), whatever happened to the test. */
const createdEmails = new Set<string>();
export const uniqueEmail = (prefix: string): string => {
  const email = `${prefix}-${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}@example.test`.toLowerCase();
  createdEmails.add(email);
  return email;
};

export interface Api<T = unknown> { success: boolean; data?: T; error?: string; code?: string; issues?: Array<{ path: string; message: string }> }
export const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });
export const claimsOf = (jwt: string): Record<string, unknown> => JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
export const subOf = (token: string): string => claimsOf(token)['sub'] as string;
export const sidOf = (token: string): string => claimsOf(token)['sid'] as string;
export const expOf = (token: string): number => claimsOf(token)['exp'] as number;

// ---------------------------------------------------------------------------
// Preconditions
// ---------------------------------------------------------------------------

/**
 * The beforeEach of every real-stack spec: Chromium only (CDP virtual authenticator); every missing
 * precondition is fixme locally and a failure under CI_KEYCLOAK=1 + CI_BACKEND=1 (keycloak-flow.yml).
 */
export async function requireRealStack(request: APIRequestContext, browserName: string, baseURL: string | undefined): Promise<void> {
  test.fixme(browserName !== 'chromium', 'CDP virtual authenticator is Chromium-only');
  // These specs CREATE and DELETE users and trips and (some) change realm settings: never against a server that is not a
  // throwaway or staging one unless the person running them says so (docs/SELF-HOSTING.md, "Running the real-stack specs").
  const local = (u: string) => ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(u).hostname);
  const remote = [KEYCLOAK_URL, API_URL, baseURL ?? ''].filter((u) => u !== '' && !local(u));
  expect(remote.length === 0 || process.env['E2E_ALLOW_NON_LOCAL'] === '1', `refusing to run against a non-local server (${remote.join(', ')}): set E2E_ALLOW_NON_LOCAL=1 only for a staging or sandbox stack, never for production data`).toBe(true);
  const realm = await probe(request, `${KEYCLOAK_URL}/realms/${REALM}`);
  const health = API_URL ? await probe(request, `${API_URL}/api/health`) : null;
  const app = await probe(request, `${baseURL}dashboard.html`);
  const up = !!realm?.ok() && !!health?.ok() && !!app?.ok() && HAS_ADMIN && !!MASTER_PW_FILE;
  test.fixme(!up && !(REQUIRE_KC && REQUIRE_BACKEND), 'needs Keycloak, the backend (E2E_API_URL), KC_ADMIN_CLIENT_ID/SECRET, KC_MASTER_ADMIN_PASSWORD_FILE and the built frontend on :5173 (scripts/ci/keycloak-flow.sh + registration-stack.sh, or scripts/ci/local-real-stack.sh)');
  expect(realm?.ok(), `realm ${REALM}: ${probeReport(`${KEYCLOAK_URL}/realms/${REALM}`)}`).toBe(true);
  expect(health?.ok(), `backend: ${API_URL ? probeReport(`${API_URL}/api/health`) : '(E2E_API_URL unset)'}`).toBe(true);
  expect(app?.ok(), `frontend: ${probeReport(`${baseURL}dashboard.html`)}`).toBe(true);
  expect(HAS_ADMIN, 'KC_ADMIN_CLIENT_ID/SECRET').toBe(true);
  expect(MASTER_PW_FILE, 'KC_MASTER_ADMIN_PASSWORD_FILE').not.toBe('');
  expect(await app!.text(), 'frontend must be built with the Keycloak URL (Sign up is hidden otherwise)').toContain('data-signup');
}

// ---------------------------------------------------------------------------
// Browser-side helpers
// ---------------------------------------------------------------------------

export async function virtualAuthenticator(page: Page): Promise<{ cdp: CDPSession; authenticatorId: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { cdp, authenticatorId };
}

/** A browser without WebAuthn (an old device): Keycloak offers the password under "Try another way". */
export async function withoutWebAuthn(page: Page): Promise<void> {
  await page.addInitScript(() => {
    delete (window as { PublicKeyCredential?: unknown }).PublicKeyCredential;
  });
}

/** Newest 6-digit code mailed to `email` whose subject matches (polls the mailbox; no sleeps). */
export async function mailedCode(request: APIRequestContext, email: string, subject: RegExp, after = 0): Promise<string> {
  let code = '';
  await expect
    .poll(async () => {
      const res = await request.get(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`);
      const list = (await res.json()) as { messages?: Array<{ ID: string; Subject: string; Created?: string }> };
      const hit = list.messages?.find((m) => subject.test(m.Subject) && (!after || !m.Created || Date.parse(m.Created) >= after));
      if (!hit) return '';
      const msg = (await (await request.get(`${MAILPIT_URL}/api/v1/message/${hit.ID}`)).json()) as { Text: string };
      code = msg.Text.match(/^(\d{6})$/m)?.[1] ?? '';
      return code;
    }, { message: `a code mailed to ${email}`, timeout: 20_000 })
    .toMatch(/^\d{6}$/);
  return code;
}

/** Landing -> Sign up -> registration form -> passkey enrolment -> back in the app. */
export async function signUp(page: Page, email: string, beforePasskey?: () => Promise<void>): Promise<void> {
  await page.goto('');
  // The landing has ONE primary action, in the hero (the top bar no longer repeats Sign up).
  await page.locator('#landing-signup-btn').click();
  await expect(page.locator('#kc-register-form')).toBeVisible();
  await page.locator('input[name="email"]').fill(email);
  await page.locator('#kc-register-form [type="submit"]').click();
  await expect(page.locator('#registerWebAuthn')).toBeEnabled();
  await beforePasskey?.();
  await page.locator('#registerWebAuthn').click();
  await page.waitForURL(/\/tplan\/dashboard\.html/);
}

/**
 * Sign up with a passkey and land on the dashboard with a verified address: the address is marked verified in
 * Keycloak between the passkey step and the first token, so the verification screen (and its per-IP mail
 * budget) is not spent. real-stack-journeys.spec.ts journey 1 covers the real verification.
 */
export async function signUpVerified(page: Page, email: string, setEmailVerified: (u: string, v: boolean) => Promise<void>): Promise<void> {
  const trouble = watchPageTrouble(page);
  await signUp(page, email, () => setEmailVerified(email, true));
  try {
    await expect(page.locator('#dashboard-greeting')).toContainText(/Hello|My Trips/, { timeout: 20_000 });
  } catch (err) {
    // One failure here (a page that stayed on its skeleton, "My Trips" for the whole 20 s, with the "taking longer"
    // block over it) could not be told apart from the log alone: say whether the app's module ever started, what
    // the page shows, and which requests or scripts failed.
    const report = await describeDashboard(page, trouble);
    await test.info().attach('sign-up-diagnostics', { body: report, contentType: 'text/plain' }).catch(() => {});
    throw new Error(`${err instanceof Error ? err.message : String(err)}\n\nsignUpVerified diagnostics (the sign-up itself was not the subject of the test):\n${report}`);
  }
  await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' })).toBeVisible();
}

/** Failed requests, uncaught errors and console errors of a page, with the time since the watch began. Paths only: no query, no token. */
function watchPageTrouble(page: Page): () => string {
  const started = Date.now();
  const seen: string[] = [];
  const note = (what: string): void => {
    if (seen.length < 20) seen.push(`+${Date.now() - started} ms ${what}`);
  };
  const pathOf = (url: string): string => {
    try {
      const u = new URL(url);
      return `${u.origin}${u.pathname}`;
    } catch {
      return url.slice(0, 80);
    }
  };
  page.on('requestfailed', (r) => note(`request failed: ${r.method()} ${pathOf(r.url())} (${r.failure()?.errorText ?? 'no reason'})`));
  page.on('pageerror', (e) => note(`uncaught error: ${e.message.slice(0, 200)}`));
  page.on('console', (m) => { if (m.type() === 'error') note(`console.error: ${m.text().slice(0, 200)}`); });
  return () => (seen.length > 0 ? seen.join('\n  ') : 'none seen');
}

/** One block of text about where a dashboard stands: enough to tell "never started" from "started and wrong". */
async function describeDashboard(page: Page, trouble: () => string): Promise<string> {
  const state = await page
    .evaluate(() => ({
      path: location.pathname,
      readyState: document.readyState,
      bodyReady: document.body.classList.contains('ready'),
      navPresent: customElements.get('travel-nav') !== undefined,
      verifyScreen: document.querySelector('#verify-email') !== null,
      sessionNotice: document.querySelector('#session-ended-notice') !== null,
      scriptEntriesDone: performance.getEntriesByType('resource').filter((e) => (e as PerformanceResourceTiming).initiatorType === 'script').length,
      scriptTags: document.querySelectorAll('script[type="module"]').length,
      text: (document.querySelector('main')?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
    }))
    .then((s) => JSON.stringify(s))
    .catch((e: unknown) => `page not readable: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
  return `page: ${state}\ntrouble:\n  ${trouble()}`;
}

/**
 * Sign in on an "old device" (no WebAuthn, e.g. the user's second browser) with a password, through the app's
 * own Sign in button and Keycloak's real pages: username, "Try another way" -> Password, password, back in the app.
 * Returns when the page shows Sign out.
 */
export async function signInWithPassword(page: Page, email: string, password: string, opts: { from?: string; rememberMe?: boolean } = {}): Promise<void> {
  const from = opts.from ?? 'dashboard.html';
  await page.goto(from);
  const signIn = page.locator('travel-nav').getByRole('button', { name: 'Sign in' });
  await expect(signIn).toBeVisible();
  await signIn.click();
  const username = page.locator('input[name="username"]');
  await expect(username).toBeVisible();
  const post = () => page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/'));
  await username.fill(email);
  if (opts.rememberMe !== undefined) await page.locator('#rememberMe').setChecked(opts.rememberMe);
  await Promise.all([post(), username.press('Enter')]);
  const tryAnother = page.locator('#try-another-way');
  const passwordField = page.locator('input[name="password"]');
  await expect(tryAnother.or(passwordField)).toBeVisible();
  if (await tryAnother.isVisible()) {
    await Promise.all([post(), tryAnother.click()]);
    const option = page.locator('#kc-select-credential-form button', { hasText: /password|contraseña/i }).filter({ hasNotText: /passkey|clave de acceso/i });
    await expect(option).toHaveCount(1);
    await Promise.all([post(), option.click()]);
  }
  await expect(passwordField).toBeVisible();
  await passwordField.fill(password);
  await passwordField.press('Enter');
  await expect(page.locator('travel-nav').getByRole('button', { name: 'Sign out' }), `signed in at ${page.url()}`).toBeVisible({ timeout: 20_000 }).catch(async (err: unknown) => {
    console.log('SIGNIN-DEBUG', page.url(), JSON.stringify((await page.locator('body').innerText().catch(() => '')).slice(0, 400)));
    throw err;
  });
}

/** The newest Bearer token the page sent to the API (follows refreshes). */
export function trackBearer(page: Page): { value: string } {
  const bearer = { value: '' };
  page.on('request', (r) => {
    const header = r.headers()['authorization'];
    if (header?.startsWith('Bearer ') && r.url().startsWith(`${API_URL}/`)) bearer.value = header.slice('Bearer '.length);
  });
  return bearer;
}

export async function bearerOf(bearer: { value: string }): Promise<string> {
  await expect.poll(() => bearer.value, { message: 'the app called the API with a token' }).not.toBe('');
  return bearer.value;
}

export function trackNavigations(page: Page): string[] {
  const urls: string[] = [];
  page.on('framenavigated', (f) => {
    if (f === f.page().mainFrame()) urls.push(new URL(f.url()).pathname);
  });
  return urls;
}

export const isAuthorizeNavigation = (r: Request): boolean =>
  r.isNavigationRequest() && r.frame() === r.frame().page().mainFrame() && r.url().includes('/protocol/openid-connect/auth');

/** Counts top-level trips to Keycloak's authorize endpoint (a login redirect), whatever starts them. */
export function trackLoginRedirects(page: Page): { count: number } {
  const seen = { count: 0 };
  page.on('request', (r) => {
    if (isAuthorizeNavigation(r)) seen.count += 1;
  });
  return seen;
}

export interface ApiCall { method: string; path: string; status: number }

/** Every response of the real API to this page (OPTIONS preflights left out). */
export function trackApi(page: Page): ApiCall[] {
  const calls: ApiCall[] = [];
  page.on('response', (r) => {
    if (r.url().startsWith(`${API_URL}/api/`) && r.request().method() !== 'OPTIONS') {
      calls.push({ method: r.request().method(), path: new URL(r.url()).pathname, status: r.status() });
    }
  });
  return calls;
}

/** Statuses of the refresh_token grants this page sent to Keycloak, in order. */
export function trackRefreshes(page: Page): number[] {
  const statuses: number[] = [];
  page.on('response', (r) => {
    if (r.url() === TOKEN_URL && r.request().postData()?.includes('grant_type=refresh_token')) statuses.push(r.status());
  });
  return statuses;
}

export const tripIdOf = (page: Page): number => Number(new URL(page.url()).searchParams.get('tripId'));

/**
 * Observation window instead of a blind sleep: `read()` returned the same value `rounds` times in a
 * row, 250 ms apart. Shows that nothing (request, navigation) happens by itself after a state.
 */
export async function stays(read: () => string, rounds = 12): Promise<void> {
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

/**
 * Hold the page's refresh-token grants on the network ("Keycloak unreachable" for the app, while the
 * session itself stays as it is) until `release()`. Everything else passes through. `seen` records the
 * grants that went through and their statuses.
 */
export async function gateRefreshes(context: BrowserContext | Page): Promise<{ hold(): void; release(): void; held(): number; statuses: number[] }> {
  let held = false;
  let blocked = 0;
  const statuses: number[] = [];
  await context.route(TOKEN_URL, async (route) => {
    const form = new URLSearchParams(route.request().postData() ?? '');
    if (form.get('grant_type') !== 'refresh_token') return route.fallback();
    if (held) {
      blocked += 1;
      return route.abort('connectionfailed');
    }
    const res = await route.fetch();
    statuses.push(res.status());
    return route.fulfill({ response: res });
  });
  return { hold: () => { held = true; }, release: () => { held = false; }, held: () => blocked, statuses };
}

// ---------------------------------------------------------------------------
// Keycloak admin REST API (master realm admin of the throwaway Keycloak)
// ---------------------------------------------------------------------------

export async function masterToken(request: APIRequestContext): Promise<string> {
  const password = fs.readFileSync(MASTER_PW_FILE, 'utf8');
  const res = await request.post(`${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token`, {
    form: { grant_type: 'password', client_id: 'admin-cli', username: 'admin', password },
  });
  expect(res.ok(), 'master admin token').toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
}

export interface KcSession { id: string; username: string; start: number; lastAccess: number; rememberMe?: boolean; clients: Record<string, string> }

/** Thin admin client: each call fetches nothing but the path it names (the token is fetched once). */
export async function kcAdminApi(request: APIRequestContext) {
  const headers = auth(await masterToken(request));
  const call = async (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, data?: unknown) =>
    request.fetch(`${ADMIN_URL}${path}`, { method, headers, ...(data === undefined ? {} : { data }) });
  return {
    call,
    async userId(email: string): Promise<string> {
      const res = await call('GET', `/users?email=${encodeURIComponent(email)}&exact=true`);
      const [user] = (await res.json()) as Array<{ id: string }>;
      expect(user, `Keycloak user ${email}`).toBeTruthy();
      return user!.id;
    },
    async sessions(userId: string): Promise<KcSession[]> {
      return (await (await call('GET', `/users/${userId}/sessions`)).json()) as KcSession[];
    },
    async deleteSession(sessionId: string): Promise<number> {
      return (await call('DELETE', `/sessions/${sessionId}`)).status();
    },
    async logoutUser(userId: string): Promise<number> {
      return (await call('POST', `/users/${userId}/logout`)).status();
    },
    async setEnabled(userId: string, enabled: boolean): Promise<number> {
      return (await call('PUT', `/users/${userId}`, { enabled })).status();
    },
    async deleteUser(userId: string): Promise<number> {
      return (await call('DELETE', `/users/${userId}`)).status();
    },
    async setPassword(userId: string, password: string): Promise<number> {
      return (await call('PUT', `/users/${userId}/reset-password`, { type: 'password', value: password, temporary: false })).status();
    },
    async credentials(userId: string): Promise<Array<{ id: string; type: string; userLabel?: string; createdDate?: number; credentialData?: string }>> {
      return (await (await call('GET', `/users/${userId}/credentials`)).json()) as Array<{ id: string; type: string; userLabel?: string; createdDate?: number; credentialData?: string }>;
    },
    async deleteCredential(userId: string, credentialId: string): Promise<number> {
      return (await call('DELETE', `/users/${userId}/credentials/${credentialId}`)).status();
    },
  };
}

type RealmPatch = Record<string, number | boolean>;

/** The values the realm had before any withRealm of this worker touched it (restored by cleanupRealStack). */
const realmBaseline: RealmPatch = {};

async function putRealm(data: RealmPatch): Promise<void> {
  const own = await pwRequest.newContext();
  try {
    const restored = await own.put(ADMIN_URL, { headers: auth(await masterToken(own)), data });
    expect(restored.status(), 'realm settings restored').toBe(204);
  } finally {
    await own.dispose();
  }
}

/**
 * Apply `patch` to the realm, run `body`, then put the previous values back. The restore runs in a `finally`, with its
 * own request context and a fresh master token (they live 60 s, a long test outlives the one it started with). It is
 * repeated by `cleanupRealStack` (an afterEach hook): a test that times out does not run its own `finally` in time.
 */
export async function withRealm(request: APIRequestContext, patch: RealmPatch, body: () => Promise<void>): Promise<void> {
  test.fixme(!MASTER_PW_FILE && !REQUIRE_KC, 'needs KC_MASTER_ADMIN_PASSWORD_FILE (throwaway Keycloak) to change realm settings');
  expect(MASTER_PW_FILE, 'KC_MASTER_ADMIN_PASSWORD_FILE').not.toBe('');
  // Token lifetimes and SSO limits are global to the realm: on a non-local Keycloak they would hit every real user.
  test.fixme(new URL(KEYCLOAK_URL).hostname !== 'localhost' && new URL(KEYCLOAK_URL).hostname !== '127.0.0.1' && process.env['E2E_ALLOW_REALM_CHANGES'] !== '1',
    'changes realm settings: on a non-local Keycloak set E2E_ALLOW_REALM_CHANGES=1 (a sandbox realm only)');
  const headers = auth(await masterToken(request));
  const before = (await (await request.get(ADMIN_URL, { headers })).json()) as RealmPatch;
  for (const key of Object.keys(patch)) if (!(key in realmBaseline)) realmBaseline[key] = before[key]!;
  expect((await request.put(ADMIN_URL, { headers, data: patch })).status()).toBe(204);
  try {
    await body();
  } finally {
    await putRealm(Object.fromEntries(Object.keys(patch).map((k) => [k, realmBaseline[k]!])));
  }
}

/**
 * afterEach of every real-stack spec: put back every realm setting a test touched and delete every user a test
 * created (by address), also after a failure or a timeout. Idempotent. Throws if it cannot, so a stack left dirty is a
 * red test, not a silent source of the next test's failure.
 */
export async function cleanupRealStack(): Promise<void> {
  if (!MASTER_PW_FILE) return;
  if (Object.keys(realmBaseline).length > 0) {
    await putRealm({ ...realmBaseline });
    for (const k of Object.keys(realmBaseline)) delete realmBaseline[k];
  }
  if (createdEmails.size === 0) return;
  const own = await pwRequest.newContext();
  try {
    const headers = auth(await masterToken(own));
    for (const email of createdEmails) {
      const found = (await (await own.get(`${ADMIN_URL}/users?email=${encodeURIComponent(email)}&exact=true`, { headers })).json()) as Array<{ id: string }>;
      for (const user of found) expect([204, 404], `delete ${email}`).toContain((await own.delete(`${ADMIN_URL}/users/${user.id}`, { headers })).status());
    }
    createdEmails.clear();
  } finally {
    await own.dispose();
  }
}

// ---------------------------------------------------------------------------
// Real API helpers
// ---------------------------------------------------------------------------

/** POST /api/trips with a bearer token; creates a trip to open pages on. */
export async function createTripViaApi(request: APIRequestContext, token: string, name: string, extra: Record<string, unknown> = {}): Promise<number> {
  const res = await request.post(`${API_URL}/api/trips`, {
    headers: auth(token),
    data: { name, start_date: '2026-08-01', end_date: '2026-08-05', is_public: false, ...extra },
  });
  expect(res.status(), await res.text()).toBe(201);
  return ((await res.json()) as Api<{ id: number }>).data!.id;
}

/** A user the tests create straight in Keycloak and sign in with the real browser flow (see signIn in realStack.ts). */
export async function newBrowserContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });
}
