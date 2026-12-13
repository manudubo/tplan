import { expect, test } from './fixtures/kc-admin';
import { probe, probeReport } from './fixtures/probe';
import type { APIRequestContext, BrowserContext, CDPSession, Page } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import postgres from 'postgres';

/**
 * REG-01..07 — self-registration on the japan-trip realm (terraform/keycloak/flows.tf,
 * registration-passkey) against the CI-pinned REAL Keycloak + Mailpit, driven directly (the
 * app redirect URI is only observed, as in idp-flow.spec.ts).
 *
 * Keycloak part (runs in keycloak-flow.yml, CI_KEYCLOAK=1 makes every precondition
 * required):
 *   - the form asks for the e-mail (= username) and optional names, never a password;
 *   - the account must enrol a passkey before any authorization code is issued
 *     (virtual authenticator), and ends with exactly one credential: the passkey;
 *   - Keycloak sends NO verification link (the backend verifies with a 6-digit code)
 *     and the access token carries email_verified=false for the new account;
 *   - without WebAuthn the enrolment cannot finish: no code, the theme offers the
 *     e-mail recovery page, and the half-created account (no credential) can never
 *     sign in with its username alone;
 *   - a password smuggled into the registration POST is ignored;
 *   - duplicate e-mail: Keycloak's own message, "Email already exists." up to 26.6 and "This email is already associated with an existing account." since 26.8 (documented enumeration);
 *   - registration disabled → the registration endpoint refuses.
 *
 * Backend part (e-mail code verification, recovery "password campaign"): needs the
 * backend from the backend work stream (POST /api/auth/email-verify/*,
 * /api/auth/recovery/*) running against this Keycloak and Mailpit. It runs when
 * E2E_API_URL points at it and is fixme otherwise; CI_BACKEND=1 makes it required.
 */

const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const REALM = process.env.KEYCLOAK_REALM ?? 'japan-trip';
const MAILPIT_URL = process.env.MAILPIT_URL ?? 'http://localhost:8025';
const API_URL = process.env.E2E_API_URL ?? '';
const REDIRECT_URI = 'http://localhost:5173/tplan/dashboard.html';
const RECOVER_PAGE = 'http://localhost:5173/tplan/recover.html';
const REQUIRE_KC = process.env.CI_KEYCLOAK === '1';
const REQUIRE_BACKEND = process.env.CI_BACKEND === '1';
const HAS_ADMIN = !!process.env.KC_ADMIN_CLIENT_ID && !!process.env.KC_ADMIN_CLIENT_SECRET;
/** Master admin password FILE of the throwaway Keycloak (scripts/ci/keycloak-flow.sh). */
const MASTER_PW_FILE = process.env.KC_MASTER_ADMIN_PASSWORD_FILE ?? '';

// Toggling realm registration affects every request to the realm: keep this file serial.
/**
 * The API compares whole seconds (iat < floor(security epoch)): a token minted in the very second of a
 * recovery is not older than it. The CI stack answers a whole flow within one second, a real person
 * never does, so let the clock move on before recovering.
 */
async function clockPassesTokenSecond(token: string): Promise<void> {
  const issuedAt = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')).iat as number;
  await expect.poll(() => Math.floor(Date.now() / 1000), { intervals: [100], message: 'the clock passes the token second' }).toBeGreaterThan(issuedAt);
}

test.describe.configure({ mode: 'serial' });

function pkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
}

function registrationUrl(challenge: string): string {
  return (
    `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/registrations` +
    '?client_id=japan-trip-frontend' +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
    '&response_type=code&scope=openid&ui_locales=en' +
    `&code_challenge=${challenge}&code_challenge_method=S256`
  );
}

function authUrl(challenge: string): string {
  return registrationUrl(challenge).replace('/registrations?', '/auth?');
}

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@example.test`;
}

/** Codes Keycloak sent to the app redirect URI (request event: sees 302 targets). */
function trackCodes(page: Page): string[] {
  const codes: string[] = [];
  page.on('request', (r) => {
    if (r.url().startsWith(REDIRECT_URI)) {
      const code = new URL(r.url()).searchParams.get('code');
      if (code) codes.push(code);
    }
  });
  return codes;
}

/**
 * Like trackCodes, but the app is never served: the final POST of the sign-up is answered by Keycloak with a 302 to
 * REDIRECT_URI, and that answer is read here (`maxRedirects: 0`) and replaced by a blank page, so the code is
 * captured and the browser never loads the dashboard. Aborting the redirect target with `page.route(REDIRECT_URI)`
 * does NOT work: Chromium follows the 302 without routing its target, so the app loaded, found the unverified
 * account and asked for the e-mail code itself, racing the spec's own request (429 otp_pending, seen in idp-flow
 * runs 41055002412, 41055966007 and 41832413484: the diagnostic printed a dashboard.html?code=... frame calling
 * /api/users/me and POST /api/auth/email-verify/request). Must be awaited before the page navigates.
 */
async function holdRedirect(page: Page): Promise<string[]> {
  const codes: string[] = [];
  await page.route('**/login-actions/**', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const res = await route.fetch({ maxRedirects: 0 });
    const location = res.headers()['location'];
    if (location?.startsWith(REDIRECT_URI)) {
      const code = new URL(location).searchParams.get('code');
      if (code) codes.push(code);
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>redirect held</title>' });
    }
    return route.fulfill({ response: res });
  });
  return codes;
}

async function submitForm(page: Page, submit: string): Promise<void> {
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/')),
    page.locator(submit).click(),
  ]);
  await page.waitForLoadState('domcontentloaded');
}

/** Fill and post the registration form (no password field may exist). */
async function fillRegistration(page: Page, email: string, extra: { first?: string; last?: string } = {}): Promise<void> {
  const form = page.locator('#kc-register-form');
  await expect(form).toBeVisible();
  await expect(page.locator('#kc-register-form input[type="password"]')).toHaveCount(0);
  await expect(page.locator('#kc-register-form input[name="username"]')).toHaveCount(0);
  await page.locator('input[name="email"]').fill(email);
  if (extra.first) await page.locator('input[name="firstName"]').fill(extra.first);
  if (extra.last) await page.locator('input[name="lastName"]').fill(extra.last);
  await submitForm(page, '#kc-register-form [type="submit"]');
}

async function addVirtualAuthenticator(page: Page): Promise<{ cdp: CDPSession; authenticatorId: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

async function withoutWebAuthn(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    delete (window as { PublicKeyCredential?: unknown }).PublicKeyCredential;
  });
}

async function exchangeCode(request: APIRequestContext, code: string, verifier: string): Promise<Record<string, unknown>> {
  const res = await request.post(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`, {
    form: {
      grant_type: 'authorization_code',
      client_id: 'japan-trip-frontend',
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
    },
  });
  expect(res.status(), await res.text()).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

function claims(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
}

/** Mailpit: number of messages addressed to `email`. */
async function mailCount(request: APIRequestContext, email: string): Promise<number> {
  const res = await request.get(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`);
  expect(res.ok()).toBe(true);
  const list = (await res.json()) as { messages_count: number; messages?: Array<{ Subject: string; From?: { Address?: string } }> };
  // A failure should say what was mailed, not only how many.
  if (list.messages_count > 0) console.log(`mail to ${email}:`, JSON.stringify((list.messages ?? []).map((m) => [m.From?.Address, m.Subject])));
  return list.messages_count;
}

/** Mailpit: the 6-digit code in the latest message to `email` (polls, no sleeps). */
/** POST /auth/email-verify/request; on failure the assertion says which status and body came back (a 429 cooldown
 *  after the app's own request reads very differently from a 5xx). */
/**
 * Ask for the sign-up code. A 429 `otp_pending` is also fine: it means a code is already on its way for this account
 * (the app's own dashboard asks for one as soon as it sees an unverified user, and when it gets there first it wins the
 * race with this request, which idp-flow saw three times). Either way the test then reads the mailed code; any other
 * answer fails.
 */
async function requestVerifyCode(request: APIRequestContext, auth: Record<string, string>): Promise<void> {
  const res = await request.post(`${API_URL}/api/auth/email-verify/request`, { headers: auth });
  const body = (await res.text()).slice(0, 200);
  const pending = res.status() === 429 && body.includes('otp_pending');
  expect(res.ok() || pending, `email-verify/request -> ${res.status()} ${body}`).toBe(true);
}

async function latestCode(request: APIRequestContext, email: string, subject?: RegExp): Promise<string> {
  let code = '';
  await expect
    .poll(async () => {
      const res = await request.get(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`);
      const list = (await res.json()) as { messages: Array<{ ID: string; Subject: string }> };
      // Newest first; `subject` tells the sign-up code from the recovery one.
      const hit = list.messages?.find((m) => !subject || subject.test(m.Subject));
      if (!hit) return '';
      const msg = (await (await request.get(`${MAILPIT_URL}/api/v1/message/${hit.ID}`)).json()) as { Text: string };
      code = msg.Text.match(/\b(\d{6})\b/)?.[1] ?? '';
      return code;
    }, { message: `a 6-digit code mailed to ${email}`, timeout: 20_000 })
    .toMatch(/^\d{6}$/);
  return code;
}

/** Passkey step → "Try another way" → password, on a browser without WebAuthn; ends with an auth code. */
async function signInWithPasswordOnOldDevice(old: BrowserContext, email: string, password: string): Promise<void> {
  const page = await old.newPage();
  const codes = trackCodes(page);
  await page.goto(authUrl(pkce().challenge));
  await page.locator('input[name="username"]').fill(email);
  await submitForm(page, '#kc-login');
  await expect(page.locator('#jp-passkey-recovery')).toHaveClass(/jp-passkey-recovery--primary/);
  await submitForm(page, '#try-another-way');
  await submitForm(page, '#kc-select-credential-form button:not(:has-text("Passkey"))');
  await page.locator('input[name="password"]').fill(password);
  await submitForm(page, '#kc-login');
  await expect.poll(() => codes.length).toBe(1);
}

/** Master-realm admin token of the throwaway Keycloak, for realm toggles only. */
async function masterToken(request: APIRequestContext): Promise<string> {
  const password = fs.readFileSync(MASTER_PW_FILE, 'utf8');
  const res = await request.post(`${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token`, {
    form: { grant_type: 'password', client_id: 'admin-cli', username: 'admin', password },
  });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
}

async function setRegistrationAllowed(request: APIRequestContext, allowed: boolean): Promise<void> {
  const token = await masterToken(request);
  const res = await request.put(`${KEYCLOAK_URL}/admin/realms/${REALM}`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { registrationAllowed: allowed },
  });
  expect(res.status()).toBe(204);
}

test.describe('Self-registration (REG-01..07)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.beforeEach(async ({ request }) => {
    const realm = await request.get(`${KEYCLOAK_URL}/realms/${REALM}`, { timeout: 5000 }).catch(() => null);
    const mail = await request.get(`${MAILPIT_URL}/api/v1/messages?limit=1`, { timeout: 5000 }).catch(() => null);
    const up = !!realm?.ok() && !!mail?.ok() && HAS_ADMIN;
    test.fixme(!up && !REQUIRE_KC, 'needs Keycloak (realm japan-trip, registration on), Mailpit and KC_ADMIN_CLIENT_ID/SECRET; CI runs it in keycloak-flow.yml');
    expect(realm?.ok(), `realm ${REALM} at ${KEYCLOAK_URL}`).toBe(true);
    expect(mail?.ok(), `Mailpit at ${MAILPIT_URL}`).toBe(true);
    expect(HAS_ADMIN, 'KC_ADMIN_CLIENT_ID/SECRET').toBe(true);
  });

  test.describe('Keycloak', () => {
    test('travelmap-recovery token carries manage-users and can look an account up (backend recovery depends on it)', async ({ request }) => {
      test.fixme(!process.env.KC_RECOVERY_CLIENT_SECRET && !REQUIRE_KC, 'needs KC_RECOVERY_CLIENT_ID/SECRET (keycloak-flow.sh apply writes them)');
      const tokenRes = await request.post(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`, {
        form: {
          grant_type: 'client_credentials',
          client_id: process.env.KC_RECOVERY_CLIENT_ID ?? 'travelmap-recovery',
          client_secret: process.env.KC_RECOVERY_CLIENT_SECRET ?? '',
        },
      });
      expect(tokenRes.status()).toBe(200);
      const token = (await tokenRes.json()) as { access_token: string };
      const roles = (claims(token.access_token)['resource_access'] as Record<string, { roles: string[] }> | undefined)?.['realm-management']?.roles;
      expect(roles).toEqual(['manage-users']);
      const find = await request.get(`${KEYCLOAK_URL}/admin/realms/${REALM}/users?email=nobody%40example.test&exact=true`, {
        headers: { Authorization: `Bearer ${token.access_token}` },
      });
      expect(find.status()).toBe(200);
    });

    test('passkey sign-up: no password asked, passkey enrolled, no Keycloak mail, email_verified=false', async ({ page, request, kcAdmin, browserName }) => {
      test.fixme(browserName !== 'chromium', 'CDP virtual authenticator is Chromium-only');
      const email = uniqueEmail('reg-passkey');
      const { cdp, authenticatorId } = await addVirtualAuthenticator(page);
      const { verifier, challenge } = pkce();
      try {
        const codes = trackCodes(page);
        await page.goto(registrationUrl(challenge));
        await fillRegistration(page, email); // names are optional
        // The account exists now, but no code until the passkey is enrolled.
        expect(codes).toHaveLength(0);
        const register = page.locator('#registerWebAuthn');
        await expect(register).toBeVisible();
        await expect(page.locator('#jp-passkey-recovery-link')).toBeVisible();
        await register.click();
        await expect.poll(() => codes.length).toBe(1);

        expect(await kcAdmin.credentialTypes(email)).toEqual(['webauthn-passwordless']);
        const tokens = await exchangeCode(request, codes[0]!, verifier);
        const access = claims(tokens['access_token'] as string);
        expect(access['email']).toBe(email);
        expect(access['preferred_username']).toBe(email);
        // REG-02: the backend gates the API on this (plus its own verified flag).
        expect(access['email_verified']).toBe(false);
        // Keycloak's VERIFY_EMAIL link is off: nothing was mailed by Keycloak.
        expect(await mailCount(request, email)).toBe(0);
      } finally {
        await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
        await kcAdmin.deleteUser(email);
      }
    });

    test('sign-up on a device without WebAuthn: no code, recovery link offered, the credential-less account cannot sign in', async ({ browser, kcAdmin }) => {
      const email = uniqueEmail('reg-nowebauthn');
      const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      await withoutWebAuthn(context);
      const page = await context.newPage();
      const { challenge } = pkce();
      try {
        const codes = trackCodes(page);
        await page.goto(registrationUrl(challenge));
        await fillRegistration(page, email, { first: 'No', last: 'WebAuthn' });
        // No WebAuthn here: the enrolment button could only fail, so the theme hides it and the e-mail code is the one action.
        await expect(page.locator('#registerWebAuthn')).toBeHidden();
        const link = page.locator('#jp-passkey-recovery-link');
        await expect(link).toBeVisible();
        await expect(page.locator('#jp-passkey-recovery')).toHaveClass(/jp-passkey-recovery--primary/);
        expect(await link.getAttribute('href')).toBe(RECOVER_PAGE);
        // Submitting the enrolment anyway (the button is hidden, so by script) cannot complete without WebAuthn.
        await page.locator('#registerWebAuthn').evaluate((el: HTMLElement) => el.click());
        await expect(page.locator('#registerWebAuthn, #kc-error-message, .alert-error').first()).toBeAttached();
        expect(codes).toHaveLength(0);
        expect(await kcAdmin.credentialTypes(email)).toEqual([]);

        // KC-01 on the half-created account: a fresh sign-in with the username alone
        // must never issue a code, and offers neither a password nor enrolment.
        await context.clearCookies();
        const login = pkce();
        await page.goto(authUrl(login.challenge));
        await page.locator('input[name="username"]').fill(email);
        await submitForm(page, '#kc-login');
        expect(codes).toHaveLength(0);
        await expect(page.locator('input[name="password"]')).toHaveCount(0);
        await expect(page.locator('#registerWebAuthn')).toHaveCount(0);
        await expect(page.locator('#kc-error-message, .alert-error').first()).toContainText(/invalid username or password/i);
      } finally {
        await context.close();
        await kcAdmin.deleteUser(email);
      }
    });

    test('a password smuggled into the registration POST is ignored', async ({ page, kcAdmin }) => {
      const email = uniqueEmail('reg-smuggle');
      const { challenge } = pkce();
      try {
        await page.goto(registrationUrl(challenge));
        await expect(page.locator('#kc-register-form')).toBeVisible();
        await page.evaluate(() => {
          const form = document.getElementById('kc-register-form') as HTMLFormElement;
          for (const name of ['password', 'password-confirm']) {
            const input = document.createElement('input');
            input.type = 'hidden';
            input.name = name;
            input.value = 'Smuggled-Password-123!';
            form.appendChild(input);
          }
        });
        await fillRegistration(page, email);
        await expect(page.locator('#registerWebAuthn')).toBeVisible();
        expect(await kcAdmin.credentialTypes(email)).toEqual([]);
      } finally {
        await kcAdmin.deleteUser(email);
      }
    });

    test('duplicate e-mail: Keycloak refuses with its standard message (documented enumeration)', async ({ page, kcAdmin }) => {
      const email = uniqueEmail('reg-dup');
      await kcAdmin.createUser(email, 'Existing-User-Pw-1!');
      const { challenge } = pkce();
      try {
        const codes = trackCodes(page);
        await page.goto(registrationUrl(challenge));
        await fillRegistration(page, email.toUpperCase()); // case-insensitive
        await expect(page.locator('#kc-register-form')).toBeVisible();
        await expect(page.locator('#input-error-email, #kc-register-form .kc-feedback-text, .alert-error').first()).toContainText(/email already exists|already associated with an existing account/i); // wording changed in Keycloak 26.8
        expect(codes).toHaveLength(0);
        expect(await kcAdmin.credentialTypes(email)).toEqual(['password']); // untouched
      } finally {
        await kcAdmin.deleteUser(email);
      }
    });

    test('registration disabled: the registration endpoint and form refuse', async ({ page, request }) => {
      test.fixme(!MASTER_PW_FILE && !REQUIRE_KC, 'needs KC_MASTER_ADMIN_PASSWORD_FILE (throwaway Keycloak) to toggle the realm');
      expect(MASTER_PW_FILE, 'KC_MASTER_ADMIN_PASSWORD_FILE').not.toBe('');
      const { challenge } = pkce();
      // Load the form while open, then close registration: the pending form must not post.
      await page.goto(registrationUrl(challenge));
      await expect(page.locator('#kc-register-form')).toBeVisible();
      await setRegistrationAllowed(request, false);
      try {
        const email = uniqueEmail('reg-closed');
        await page.locator('input[name="email"]').fill(email);
        await submitForm(page, '#kc-register-form [type="submit"]');
        await expect(page.locator('#registerWebAuthn')).toHaveCount(0);
        await expect(page.locator('body')).toContainText(/registration not allowed/i);

        const fresh = await request.get(registrationUrl(pkce().challenge), { maxRedirects: 0 });
        expect(await fresh.text()).toMatch(/registration not allowed/i);
        expect(await fresh.text()).not.toContain('kc-register-form');
        // The login page no longer links to registration.
        await page.goto(authUrl(pkce().challenge));
        await expect(page.locator('a[href*="registration"]')).toHaveCount(0);
      } finally {
        await setRegistrationAllowed(request, true);
      }
    });
  });

  test.describe('with the backend (e-mail code + recovery)', () => {
    test.beforeEach(async ({ request }) => {
      const health = API_URL ? await probe(request, `${API_URL}/api/health`) : null;
      const up = !!health?.ok();
      test.fixme(!up && !REQUIRE_BACKEND, 'needs the backend with /api/auth/email-verify and /api/auth/recovery (E2E_API_URL); keycloak-flow.yml runs Keycloak only');
      expect(up, `backend: ${API_URL ? probeReport(`${API_URL}/api/health`) : '(E2E_API_URL unset)'}`).toBe(true);
    });

    test('sign-up → API refuses (403 email_not_verified) → 6-digit code by e-mail → API unlocked', async ({ page, request, kcAdmin, browserName }) => {
      test.fixme(browserName !== 'chromium', 'CDP virtual authenticator is Chromium-only');
      const email = uniqueEmail('reg-otp');
      const { cdp, authenticatorId } = await addVirtualAuthenticator(page);
      const { verifier, challenge } = pkce();
      try {
        const codes = await holdRedirect(page);
        // Diagnostic (idp-flow failed twice on a 429 otp_pending here): who else calls the API for this
        // account? Every request any page of this context sends to the API, and every page it opens.
        const seen: string[] = [];
        page.context().on('request', (r) => {
          if (API_URL && r.url().startsWith(API_URL)) seen.push(`${new Date().toISOString()} ${r.method()} ${r.url()} from ${r.frame()?.url() ?? '?'}`);
        });
        page.context().on('page', (p) => seen.push(`${new Date().toISOString()} new page ${p.url()}`));
        // Only the code in the redirect matters here: holdRedirect never serves the app, whose dashboard would
        // request an e-mail code for the unverified user and race the explicit request below (429 cooldown).
        await page.goto(registrationUrl(challenge));
        await fillRegistration(page, email);
        await page.locator('#registerWebAuthn').click();
        await expect.poll(() => codes.length).toBe(1);
        const token = (await exchangeCode(request, codes[0]!, verifier))['access_token'] as string;
        const auth = { Authorization: `Bearer ${token}` };

        const me = await request.get(`${API_URL}/api/users/me`, { headers: auth });
        expect(me.ok()).toBe(true);
        expect(((await me.json()) as { data: { email_verified: boolean } }).data.email_verified).toBe(false);
        const trips = await request.get(`${API_URL}/api/trips`, { headers: auth });
        expect(trips.status()).toBe(403);
        expect(JSON.stringify(await trips.json())).toContain('email_not_verified');

        await requestVerifyCode(request, auth).catch((e: unknown) => {
          throw new Error(`${String(e)}\nbrowser calls to the API before the spec's own request:\n${seen.join('\n') || '(none)'}`);
        });
        const code = await latestCode(request, email, /confirm|confirmar/i);
        const confirm = await request.post(`${API_URL}/api/auth/email-verify/confirm`, { headers: auth, data: { code } });
        expect(confirm.ok(), await confirm.text()).toBe(true);
        // Single use.
        const replay = await request.post(`${API_URL}/api/auth/email-verify/confirm`, { headers: auth, data: { code } });
        expect(replay.ok()).toBe(false);

        expect((await request.get(`${API_URL}/api/trips`, { headers: auth })).ok()).toBe(true);
      } finally {
        await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
        await kcAdmin.deleteUser(email);
      }
    });

    test('interrupted registration without a first API login → browser email recovery → password login', async ({ browser, request, kcAdmin }) => {
      const email = uniqueEmail('reg-interrupted').replace('@example.test', '@hotmail.com');
      const password = `Recovered-${crypto.randomBytes(8).toString('hex')}`;
      const registration = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      await withoutWebAuthn(registration);
      const page = await registration.newPage();
      const codes = trackCodes(page);
      let recovery: BrowserContext | undefined;
      const db = postgres(process.env.POSTGRES_URL!);
      try {
        await page.goto(registrationUrl(pkce().challenge));
        await fillRegistration(page, ` ${email} `, { first: ' Pending ', last: ' Registration ' });
        // No WebAuthn here: the theme hides the enrolment button, so the attempt is made by script.
        await expect(page.locator('#registerWebAuthn')).toBeHidden();
        await page.locator('#registerWebAuthn').evaluate((el: HTMLElement) => el.click());
        expect(codes).toHaveLength(0);
        expect(await kcAdmin.credentialTypes(email)).toEqual([]);
        // No synthetic provisioning: this is precisely the state that previously received no mail.
        expect(await db`SELECT id FROM users WHERE lower(email) = ${email}`).toHaveLength(0);
        await registration.close();

        // The recovery page is on the app's origin, so its service worker installs and then answers the navigation that
        // Keycloak's 302 sends back to REDIRECT_URI: that hop never reaches Playwright's `request` event, trackCodes sees
        // no code and the app loads signed in (seen in idp-flow: the failure screenshot is the dashboard). Block it here.
        recovery = await browser.newContext({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });
        const recover = await recovery.newPage();
        await recover.goto(RECOVER_PAGE);
        await recover.locator('#recover-email').fill(` ${email} `);
        await recover.locator('#recover-send').click();
        await expect(recover.locator('#recover-password')).toBeVisible();
        const code = await latestCode(request, email, /recovery|recuperaci/i);
        expect(await db`SELECT id FROM users WHERE lower(email) = ${email}`).toHaveLength(0);
        await recover.locator('input[id^="recover-code-"]').first().fill(code);
        await recover.locator('#recover-password').fill(password);
        await recover.locator('#recover-confirm').fill(password);
        await recover.locator('#recover-submit').click();
        await expect(recover.locator('#recover-signin')).toBeVisible();
        expect(await kcAdmin.credentialTypes(email)).toEqual(['password']);

        // A new auth flow must accept the password directly, without asking for passkey enrolment.
        const login = pkce();
        const loginCodes = trackCodes(recover);
        await recover.route(`${REDIRECT_URI}**`, (route) => route.abort());
        await recover.goto(authUrl(login.challenge));
        await recover.locator('input[name="username"]').fill(email);
        await submitForm(recover, '#kc-login');
        await expect(recover.locator('input[name="password"]')).toBeVisible();
        await recover.locator('input[name="password"]').fill(password);
        await submitForm(recover, '#kc-login');
        await expect.poll(() => loginCodes.length).toBe(1);
        const tokens = await exchangeCode(request, loginCodes[0]!, login.verifier);
        const response = await request.get(`${API_URL}/api/trips`, {
          headers: { Authorization: `Bearer ${tokens['access_token'] as string}` },
        });
        expect(response.ok(), await response.text()).toBe(true);
      } finally {
        await registration.close();
        await recovery?.close();
        await db.end();
        await kcAdmin.deleteUser(email);
      }
    });

    test('passkey-only user on a device without WebAuthn: recovery code → new password → signs in with it', async ({ browser, request, kcAdmin, browserName }) => {
      test.fixme(browserName !== 'chromium', 'CDP virtual authenticator is Chromium-only');
      const email = uniqueEmail('reg-recover');
      const newPassword = `Recovered-${crypto.randomBytes(6).toString('hex')}`;
      const phone = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      const old = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      await withoutWebAuthn(old);
      try {
        // Sign up with a passkey on a capable device.
        const p = await phone.newPage();
        const { cdp } = await addVirtualAuthenticator(p);
        // Only the code in the redirect matters; serving the app would let its dashboard request
        // an e-mail code and race the explicit request below (429 cooldown).
        const phoneCodes = await holdRedirect(p);
        const signup = pkce();
        await p.goto(registrationUrl(signup.challenge));
        await fillRegistration(p, email);
        await p.locator('#registerWebAuthn').click();
        await expect.poll(() => phoneCodes.length).toBe(1);
        await cdp.detach();
        // What the app does on the redirect landing: the first authenticated call provisions the
        // users row. This scenario covers an established account; the interrupted-registration
        // scenario above deliberately recovers without making this authenticated call first.
        const phoneTokens = await exchangeCode(request, phoneCodes[0]!, signup.verifier);
        const token = phoneTokens['access_token'] as string;
        const auth = { Authorization: `Bearer ${token}` };
        expect((await request.get(`${API_URL}/api/users/me`, { headers: auth })).ok()).toBe(true);
        // They proved the address on the phone first (otherwise recovery treats the account as a
        // possible squat and removes the passkey: see the squatting test below).
        await requestVerifyCode(request, auth);
        const verifyCode = await latestCode(request, email, /confirm|confirmar/i);
        expect((await request.post(`${API_URL}/api/auth/email-verify/confirm`, { headers: auth, data: { code: verifyCode } })).ok()).toBe(true);
        expect(await kcAdmin.credentialTypes(email)).toEqual(['webauthn-passwordless']);

        // Unknown and known addresses get the same answer (anti-enumeration).
        const unknown = await request.post(`${API_URL}/api/auth/recovery/request`, { data: { email: uniqueEmail('nobody') } });
        const known = await request.post(`${API_URL}/api/auth/recovery/request`, { data: { email } });
        expect(known.status()).toBe(202);
        expect(unknown.status()).toBe(202);
        expect(await unknown.text()).toBe(await known.text());

        expect((await kcAdmin.getUserSessions(email)).length, 'the phone is signed in before recovery').toBeGreaterThanOrEqual(1);
        const code = await latestCode(request, email, /recovery|recuperaci/i);
        await clockPassesTokenSecond(token);
        const confirm = await request.post(`${API_URL}/api/auth/recovery/confirm`, { data: { email, code, new_password: newPassword } });
        expect(confirm.ok(), await confirm.text()).toBe(true);
        // Verified owner: the passkey they enrolled stays next to the new password.
        expect((await kcAdmin.credentialTypes(email)).sort()).toEqual(['password', 'webauthn-passwordless']);
        // SESS-AUDIT-03: the session that was signed in before (a stolen phone, say) is gone, and its
        // refresh token no longer works, although the account was verified and kept its passkey.
        await expect.poll(async () => (await kcAdmin.getUserSessions(email)).length, { message: 'sessions after recovery' }).toBe(0);
        const stale = await request.post(`${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/token`, {
          form: { grant_type: 'refresh_token', client_id: 'japan-trip-frontend', refresh_token: phoneTokens['refresh_token'] as string },
        });
        expect(stale.status()).toBe(400);
        expect(((await stale.json()) as { error: string }).error).toBe('invalid_grant');
        // RI-01: the access token the phone held is still inside its 5 minutes, but the API refuses it
        // for the rest of its life: recovery sets the account's security epoch.
        for (const path of ['/api/users/me', '/api/trips']) {
          const res = await request.get(`${API_URL}${path}`, { headers: auth });
          expect(res.status(), `${path} with a pre-recovery token`).toBe(401);
          expect(((await res.json()) as { code: string }).code).toBe('token_revoked');
          expect(res.headers()['www-authenticate']).toBe('Bearer error="invalid_token"');
        }

        await signInWithPasswordOnOldDevice(old, email, newPassword);
      } finally {
        await phone.close();
        await old.close();
        await kcAdmin.deleteUser(email);
      }
    });

    test('squatting: someone registers a stranger\'s address; the real owner recovers it and the squatter\'s passkey is gone', async ({ browser, request, kcAdmin, browserName }) => {
      test.fixme(browserName !== 'chromium', 'CDP virtual authenticator is Chromium-only');
      const email = uniqueEmail('reg-squat');
      const newPassword = `Owner-${crypto.randomBytes(6).toString('hex')}`;
      const squatter = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      const owner = await browser.newContext({ storageState: { cookies: [], origins: [] } });
      await withoutWebAuthn(owner);
      try {
        const p = await squatter.newPage();
        const { cdp } = await addVirtualAuthenticator(p);
        // Only the code in the redirect matters; serving the app would let its dashboard request
        // an e-mail code and race the explicit request below (429 cooldown).
        const codes = await holdRedirect(p);
        const signup = pkce();
        await p.goto(registrationUrl(signup.challenge));
        await fillRegistration(p, email);
        await p.locator('#registerWebAuthn').click();
        await expect.poll(() => codes.length).toBe(1);
        await cdp.detach();
        const token = (await exchangeCode(request, codes[0]!, signup.verifier))['access_token'] as string;
        const auth = { Authorization: `Bearer ${token}` };
        // The squatter has a working session but the gate keeps the account unusable.
        expect((await request.get(`${API_URL}/api/users/me`, { headers: auth })).ok()).toBe(true);
        expect((await request.get(`${API_URL}/api/trips`, { headers: auth })).status()).toBe(403);
        // They cannot read the owner's mailbox: a guess is refused.
        await requestVerifyCode(request, auth);
        const guess = await request.post(`${API_URL}/api/auth/email-verify/confirm`, { headers: auth, data: { code: '000000' } });
        expect(guess.status()).toBe(400);
        expect(await kcAdmin.credentialTypes(email)).toEqual(['webauthn-passwordless']);

        // The real owner (mailbox access) uses recovery.
        expect((await request.post(`${API_URL}/api/auth/recovery/request`, { data: { email } })).status()).toBe(202);
        const code = await latestCode(request, email, /recovery|recuperaci/i);
        await clockPassesTokenSecond(token);
        const confirm = await request.post(`${API_URL}/api/auth/recovery/confirm`, { data: { email, code, new_password: newPassword } });
        expect(confirm.ok(), await confirm.text()).toBe(true);
        // The squatter's passkey is deleted; only the owner's password remains.
        expect(await kcAdmin.credentialTypes(email)).toEqual(['password']);
        // RI-01: the squatter's access token (still unexpired) must not inherit the verification the
        // recovery just granted: before it was 403 on trips, it must not become 200, it is 401.
        for (const path of ['/api/users/me', '/api/trips']) {
          const res = await request.get(`${API_URL}${path}`, { headers: auth });
          expect(res.status(), `${path} with the squatter's token`).toBe(401);
          expect(((await res.json()) as { code: string }).code).toBe('token_revoked');
        }

        // The owner signs in with the password only.
        const page = await owner.newPage();
        const ownerCodes = trackCodes(page);
        await page.goto(authUrl(pkce().challenge));
        await page.locator('input[name="username"]').fill(email);
        await submitForm(page, '#kc-login');
        await page.locator('input[name="password"]').fill(newPassword);
        await submitForm(page, '#kc-login');
        await expect.poll(() => ownerCodes.length).toBe(1);
      } finally {
        await squatter.close();
        await owner.close();
        await kcAdmin.deleteUser(email);
      }
    });
  });
});
