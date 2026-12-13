import { expect } from '@playwright/test';
import type { APIRequestContext, Browser, BrowserContext, Page } from '@playwright/test';
import * as fs from 'node:fs';
import crypto from 'node:crypto';

/**
 * Helpers for the contract specs that talk to the REAL Keycloak and the REAL backend
 * (contract-idp.spec.ts, contract-api.spec.ts): a password sign-in through the browser flow
 * that yields real tokens plus the real SSO cookies, and the knobs of the throwaway Keycloak.
 *
 * Environment (keycloak-flow.sh apply + registration-stack.sh write most of it):
 *   KEYCLOAK_URL, KEYCLOAK_REALM        the realm japan-trip
 *   E2E_API_URL                         the backend origin (REQUIRE_VERIFIED_EMAIL=true)
 *   E2E_APP_ORIGIN                      origin registered as redirect URI of japan-trip-frontend
 *                                       (default http://localhost:5173; the app need not be served, and
 *                                       when it is, only the inert silent-check-sso.html is loaded)
 *   KC_MASTER_ADMIN_PASSWORD_FILE       master admin password of the throwaway Keycloak
 *   CI_KEYCLOAK=1 / CI_BACKEND=1        missing preconditions FAIL instead of fixme
 */

export const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
export const REALM = process.env.KEYCLOAK_REALM ?? 'japan-trip';
export const API_URL = process.env.E2E_API_URL ?? '';
export const APP_ORIGIN = process.env.E2E_APP_ORIGIN ?? 'http://localhost:5173';
// A registered redirect page that runs no app code (it only forwards the fragment to its parent):
// the preview server of CI serves it, and nothing calls the API behind the test's back.
export const REDIRECT_URI = `${APP_ORIGIN}/tplan/silent-check-sso.html`;
export const LOGOUT_REDIRECT_URI = `${APP_ORIGIN}/tplan/index.html`;
export const CLIENT_ID = 'japan-trip-frontend';
export const REQUIRE_KC = process.env.CI_KEYCLOAK === '1';
export const REQUIRE_BACKEND = process.env.CI_BACKEND === '1';
export const HAS_ADMIN = !!process.env.KC_ADMIN_CLIENT_ID && !!process.env.KC_ADMIN_CLIENT_SECRET;
export const MASTER_PW_FILE = process.env.KC_MASTER_ADMIN_PASSWORD_FILE ?? '';

export const OIDC = `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect`;

/** Throwaway password satisfying the realm policy (length 8, upper case, digit, special). */
export const THROWAWAY_PASSWORD = 'Fidelity-Test-1!';

export const uniqueUser = (prefix: string): string => `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@local`;

export function pkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

export interface AuthorizeOptions {
  /** Space-separated scopes (default `openid`). */
  scope?: string;
  challenge?: string | null;
  state?: string;
  nonce?: string;
  prompt?: 'none' | 'login';
  responseMode?: 'fragment' | 'query';
  clientId?: string;
  redirectUri?: string;
}

/** The authorization request keycloak-js sends (PKCE S256, response_mode fragment by default). */
export function authorizeUrl(opts: AuthorizeOptions = {}): string {
  const p = new URLSearchParams({
    client_id: opts.clientId ?? CLIENT_ID,
    redirect_uri: opts.redirectUri ?? REDIRECT_URI,
    response_type: 'code',
    scope: opts.scope ?? 'openid',
    ui_locales: 'en',
    state: opts.state ?? 'contract-state',
    nonce: opts.nonce ?? 'contract-nonce',
    response_mode: opts.responseMode ?? 'fragment',
  });
  if (opts.challenge !== null) {
    p.set('code_challenge', opts.challenge ?? pkce().challenge);
    p.set('code_challenge_method', 'S256');
  }
  if (opts.prompt) p.set('prompt', opts.prompt);
  return `${OIDC}/auth?${p.toString()}`;
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  id_token: string;
  [key: string]: unknown;
}

export const claimsOf = (jwt: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;

export interface RealSession {
  context: BrowserContext;
  page: Page;
  tokens: Tokens;
  nonce: string;
}

/**
 * Sign `username` in through Keycloak's browser flow (username, then password) in a fresh browser
 * context, exchange the code (PKCE) and return the real tokens. The context keeps the SSO cookies,
 * so `context.request` can later play the silent `prompt=none` iframe and the logout redirect.
 * The redirect target is the inert silent-check-sso.html (see REDIRECT_URI).
 */
export async function signIn(browser: Browser, username: string, password: string, scope?: string): Promise<RealSession> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const { verifier, challenge } = pkce();
  const nonce = crypto.randomBytes(8).toString('hex');
  let landed = '';
  page.on('request', (r) => {
    if (r.url().startsWith(REDIRECT_URI)) landed = r.url();
  });
  // The code is read from the query string: Playwright does not report request fragments.
  await page.goto(authorizeUrl({ challenge, nonce, responseMode: 'query', ...(scope ? { scope } : {}) }));
  await page.locator('input[name="username"]').fill(username);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/')),
    page.locator('input[name="username"]').press('Enter'),
  ]);
  await expect(page.locator('input[name="password"]')).toBeVisible();
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="password"]').press('Enter');
  await expect.poll(() => landed, { message: 'Keycloak redirects to the app with a code' }).toContain('code=');
  const res = await context.request.post(`${OIDC}/token`, {
    form: {
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code: new URL(landed).searchParams.get('code')!,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    },
  });
  expect(res.status(), await res.text()).toBe(200);
  return { context, page, tokens: (await res.json()) as Tokens, nonce };
}

/** POST to the token endpoint the way keycloak-js refreshes (browser origin attached). */
export function refreshRequest(request: APIRequestContext, refreshToken: string, origin: string | null = APP_ORIGIN) {
  return request.post(`${OIDC}/token`, {
    form: { grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: refreshToken },
    ...(origin ? { headers: { origin } } : {}),
  });
}

/** Logout request keycloak-js sends: id_token_hint + client_id + registered post_logout_redirect_uri. */
export function logoutUrl(params: Record<string, string>): string {
  return `${OIDC}/logout?${new URLSearchParams(params).toString()}`;
}

/** Master-realm admin token of the throwaway Keycloak (realm toggles only). */
export async function masterToken(request: APIRequestContext): Promise<string> {
  const password = fs.readFileSync(MASTER_PW_FILE, 'utf8');
  const res = await request.post(`${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token`, {
    form: { grant_type: 'password', client_id: 'admin-cli', username: 'admin', password },
  });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
}

/** Set the realm's access-token lifespan (seconds); returns the previous value for restoring. */
export async function setAccessTokenLifespan(request: APIRequestContext, seconds: number): Promise<number> {
  const token = await masterToken(request);
  const headers = { Authorization: `Bearer ${token}` };
  const realm = (await (await request.get(`${KEYCLOAK_URL}/admin/realms/${REALM}`, { headers })).json()) as { accessTokenLifespan: number };
  const res = await request.put(`${KEYCLOAK_URL}/admin/realms/${REALM}`, { headers, data: { accessTokenLifespan: seconds } });
  expect(res.status()).toBe(204);
  return realm.accessTokenLifespan;
}

/** Realm fields as the admin API returns them. */
export type RealmSettings = Record<string, number | boolean | string>;

/** The realm's current values of `keys` (master admin of the throwaway Keycloak). */
export async function readRealm(request: APIRequestContext, ...keys: string[]): Promise<RealmSettings> {
  const token = await masterToken(request);
  const res = await request.get(`${KEYCLOAK_URL}/admin/realms/${REALM}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.ok(), 'read realm').toBe(true);
  const realm = (await res.json()) as RealmSettings;
  return Object.fromEntries(keys.map((k) => [k, realm[k]!]));
}

/** Apply `patch` to the realm, run `body`, then put the previous values back (also when `body` fails). */
export async function withRealmSettings(request: APIRequestContext, patch: RealmSettings, body: () => Promise<void>): Promise<void> {
  const previous = await readRealm(request, ...Object.keys(patch));
  const put = async (data: RealmSettings) => {
    const token = await masterToken(request);
    return request.put(`${KEYCLOAK_URL}/admin/realms/${REALM}`, { headers: { Authorization: `Bearer ${token}` }, data });
  };
  expect((await put(patch)).status(), 'realm settings changed').toBe(204);
  try {
    await body();
  } finally {
    expect((await put(previous)).status(), 'realm settings restored').toBe(204);
  }
}
