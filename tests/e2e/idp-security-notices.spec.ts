import { expect, getUserId, test } from './fixtures/kc-admin';
import type { APIRequestContext, CDPSession, Page } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * KC-EVENTS-01, against a REAL Keycloak 26.6.1 + Mailpit: the realm's `email` event listener
 * (terraform: security_notice_emails, server option spi-events-listener--email--include-events =
 * UPDATE_CREDENTIAL,REMOVE_CREDENTIAL; scripts/ci/keycloak-flow.sh sets both) mails the owner when a
 * password or a passkey is changed on Keycloak's own pages, and nothing else.
 *
 *   - a password changed with kc_action=UPDATE_PASSWORD sends EXACTLY ONE branded mail, in the user's
 *     language (Keycloak raises UPDATE_PASSWORD and UPDATE_CREDENTIAL together: only the latter is
 *     mailed), and the mail carries no secret (no password, no link, no token, no user id);
 *   - the same for adding and removing a passkey (Chromium: virtual authenticator);
 *   - failed sign-ins send nothing (LOGIN_ERROR is not mailed);
 *   - the realm stores no events and no admin events.
 *
 * No sleeps: Keycloak sends listener mail while it commits the request, before the redirect that
 * these tests wait for, so "exactly one" is checked right after the redirect and again after a
 * later request (a failed sign-in) has been answered.
 *
 * Needs Keycloak, Mailpit, KC_ADMIN_CLIENT_ID/SECRET and the master admin password file
 * (throwaway Keycloak only); CI runs it in keycloak-flow.yml (CI_KEYCLOAK=1 makes it required).
 * Backend half (the notice for changes made through our own API): backend/tests/adversarial.
 */

const KEYCLOAK_URL = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
const REALM = process.env.KEYCLOAK_REALM ?? 'japan-trip';
const MAILPIT_URL = (process.env.MAILPIT_URL ?? 'http://localhost:8025').replace(/\/+$/, '');
const MASTER_PW_FILE = process.env.KC_MASTER_ADMIN_PASSWORD_FILE ?? '';
const REQUIRE_KC = process.env.CI_KEYCLOAK === '1';
const HAS_ADMIN = !!process.env.KC_ADMIN_CLIENT_ID && !!process.env.KC_ADMIN_CLIENT_SECRET;
const APP_ORIGIN = process.env.E2E_APP_ORIGIN ?? 'https://manudubo.github.io';
const APP_REDIRECT = `${APP_ORIGIN}/tplan/dashboard.html`;
const VERIFIER = 'security-notice-verifier-value-000000000000000000';
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
const OLD_PASSWORD = 'Notice-Old-Pw-2026!aA1';
const NEW_PASSWORD = 'Notice-New-Pw-2026!bB2';

const authUrl = (lang: string, extra = '') =>
  `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/auth?client_id=japan-trip-frontend` +
  `&redirect_uri=${encodeURIComponent(APP_REDIRECT)}&response_type=code&scope=openid&ui_locales=${lang}` +
  `&code_challenge=${CHALLENGE}&code_challenge_method=S256${extra}`;

const uniqueEmail = (prefix: string) => `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@example.test`;

interface Mail {
  ID: string;
  Subject: string;
  Text: string;
  HTML: string;
}

/** Every mail addressed to `email` (Mailpit search; newest first), with its text and HTML. */
async function mailsTo(request: APIRequestContext, email: string): Promise<Mail[]> {
  const res = await request.get(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`);
  expect(res.ok(), 'Mailpit search').toBe(true);
  const list = (await res.json()) as { messages?: Array<{ ID: string }> };
  const out: Mail[] = [];
  for (const { ID } of list.messages ?? []) {
    const msg = (await (await request.get(`${MAILPIT_URL}/api/v1/message/${ID}`)).json()) as Mail;
    out.push({ ID, Subject: msg.Subject, Text: msg.Text, HTML: msg.HTML });
  }
  return out;
}

async function masterToken(request: APIRequestContext): Promise<string> {
  const password = fs.readFileSync(MASTER_PW_FILE, 'utf8').trim();
  const res = await request.post(`${KEYCLOAK_URL}/realms/master/protocol/openid-connect/token`, {
    form: { grant_type: 'password', client_id: 'admin-cli', username: 'admin', password },
  });
  expect(res.ok(), 'master admin token').toBe(true);
  return ((await res.json()) as { access_token: string }).access_token;
}

async function submit(page: Page, field: 'username' | 'password', value: string) {
  const input = page.locator(`input[name="${field}"]`);
  await expect(input).toBeVisible();
  await input.fill(value);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/')),
    input.press('Enter'),
  ]);
  await page.waitForLoadState('domcontentloaded');
}

/** Username, then password (the realm asks for the passkey first only when the user has one). */
/** Which step Keycloak serves (it may skip the username step when it still remembers the user). */
async function nextField(page: Page): Promise<'username' | 'password'> {
  const username = page.locator('input[name="username"]');
  const password = page.locator('input[name="password"]');
  await expect(username.or(password).first()).toBeVisible();
  return (await password.isVisible()) ? 'password' : 'username';
}

async function signIn(page: Page, lang: string, username: string, password: string, extra = '') {
  await page.goto(authUrl(lang, extra));
  if ((await nextField(page)) === 'username') await submit(page, 'username', username);
  await submit(page, 'password', password);
}

async function addVirtualAuthenticator(page: Page): Promise<{ cdp: CDPSession; authenticatorId: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { cdp, authenticatorId };
}

/** What a security notice must never contain: secrets, tokens, links, or the account's ids. */
function expectNoSecrets(mail: Mail, userId: string, email: string) {
  for (const part of [mail.Text, mail.HTML, mail.Subject]) {
    expect(part).not.toContain(OLD_PASSWORD);
    expect(part).not.toContain(NEW_PASSWORD);
    expect(part).not.toContain(userId);
    expect(part).not.toContain(VERIFIER);
    expect(part).not.toMatch(/eyJ[A-Za-z0-9_-]{10,}/); // a JWT
  }
  // The notice only informs: nothing to click, no action token, no address of the account in the body.
  expect(mail.Text).not.toMatch(/https?:\/\//);
  expect(mail.HTML).not.toMatch(/\bhref=|<img\b|<script\b|<link\b/i);
  expect(mail.Text).not.toContain(email);
}

// The mail tests share Keycloak's mail sink and brute-force counters: keep this file serial.
test.describe.configure({ mode: 'serial' });

test.describe('Keycloak security notices (real Keycloak + Mailpit)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.beforeEach(async ({ request, page }) => {
    const realm = await request.get(`${KEYCLOAK_URL}/realms/${REALM}`, { timeout: 5000 }).catch(() => null);
    const mail = await request.get(`${MAILPIT_URL}/api/v1/messages?limit=1`, { timeout: 5000 }).catch(() => null);
    const up = !!realm?.ok() && !!mail?.ok() && HAS_ADMIN && !!MASTER_PW_FILE;
    test.fixme(!up && !REQUIRE_KC, 'needs Keycloak, Mailpit, KC_ADMIN_CLIENT_ID/SECRET and KC_MASTER_ADMIN_PASSWORD_FILE (throwaway Keycloak); CI runs it in keycloak-flow.yml');
    expect(realm?.ok(), `realm ${REALM} at ${KEYCLOAK_URL}`).toBe(true);
    expect(mail?.ok(), `Mailpit at ${MAILPIT_URL}`).toBe(true);
    expect(HAS_ADMIN, 'KC_ADMIN_CLIENT_ID/SECRET').toBe(true);
    expect(MASTER_PW_FILE, 'KC_MASTER_ADMIN_PASSWORD_FILE').not.toBe('');
    // Never load the real app: answer the redirect target locally.
    await page.route(`${APP_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: 'app' }));
  });

  test('the realm has the e-mail listener (and Keycloak\'s own logging), stores no events and no admin events', async ({ request }) => {
    const token = await masterToken(request);
    const res = await request.get(`${KEYCLOAK_URL}/admin/realms/${REALM}`, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.ok()).toBe(true);
    const realm = (await res.json()) as { eventsListeners?: string[]; eventsEnabled?: boolean; adminEventsEnabled?: boolean; adminEventsDetailsEnabled?: boolean };
    expect([...(realm.eventsListeners ?? [])].sort()).toEqual(['email', 'jboss-logging']);
    expect(realm.eventsEnabled, 'no user events stored').toBe(false);
    expect(realm.adminEventsEnabled, 'no admin events stored').toBe(false);
    expect(realm.adminEventsDetailsEnabled).toBe(false);
  });

  for (const [lang, subject, sentence, notYou] of [
    ['es', 'Aviso de seguridad: cambió tu forma de ingresar', 'Se cambió la contraseña de tu cuenta', 'alguien podría tener acceso a tu cuenta'],
    ['en', 'Security notice: your sign-in was changed', 'The password of your account was changed', 'someone may have access to your account'],
  ] as const) {
    test(`a password changed on Keycloak's page (kc_action=UPDATE_PASSWORD) sends exactly one branded mail in ${lang}, with no secret`, async ({ page, request, kcAdmin }) => {
      const email = uniqueEmail(`notice-pw-${lang}`);
      // The realm has internationalization on (KC-I18N-01), so Keycloak mails in the user's `locale`.
      await kcAdmin.createUser(email, OLD_PASSWORD);
      await kcAdmin.clearRequiredActions(email);
      await kcAdmin.setUserLocale(email, lang);
      try {
        await signIn(page, lang, email, OLD_PASSWORD);
        await expect(page, 'signed in').toHaveURL(/[?&]code=/);
        expect(await mailsTo(request, email), 'signing in sends nothing').toHaveLength(0);

        await page.goto(authUrl(lang, '&kc_action=UPDATE_PASSWORD'));
        await page.locator('input[name="password-new"]').fill(NEW_PASSWORD);
        await page.locator('input[name="password-confirm"]').fill(NEW_PASSWORD);
        await page.locator('input[name="password-confirm"]').press('Enter');
        await expect(page, 'the action finished').toHaveURL(/kc_action_status=success/);

        // Exactly one: UPDATE_PASSWORD and UPDATE_CREDENTIAL are both raised, only one is mailed.
        const mails = await mailsTo(request, email);
        expect(mails.map((m) => m.Subject)).toEqual([subject]);
        const [mail] = mails;
        expect(mail!.Text).toContain(sentence);
        expect(mail!.Text).toContain(notYou);
        expect(mail!.HTML).toContain(`<html lang="${lang}"`);
        expect(mail!.HTML).toContain('jp-card'); // the branded layout (one look with the backend mails)
        expectNoSecrets(mail!, await getUserId(email), email);

        // A failed sign-in afterwards (LOGIN_ERROR) sends nothing, and the first mail was not followed by a second one.
        await page.context().clearCookies();
        await page.goto(authUrl(lang));
        if ((await nextField(page)) === 'username') await submit(page, 'username', email);
        await submit(page, 'password', 'definitely-the-wrong-password');
        await expect(page.locator('input[name="password"]')).toBeVisible(); // the sign-in page again, with its error
        expect((await mailsTo(request, email)).map((m) => m.Subject)).toEqual([subject]);
      } finally {
        await kcAdmin.deleteUser(email);
      }
    });
  }

  test('an address that was never verified gets no notice (a sign-up cannot be used to mail someone)', async ({ page, request, kcAdmin }) => {
    const email = uniqueEmail('notice-unverified');
    await kcAdmin.createUser(email, OLD_PASSWORD, email, false); // emailVerified = false, as after a sign-up
    await kcAdmin.clearRequiredActions(email);
    try {
      await signIn(page, 'en', email, OLD_PASSWORD);
      await expect(page, 'signed in').toHaveURL(/[?&]code=/);
      await page.goto(authUrl('en', '&kc_action=UPDATE_PASSWORD'));
      await page.locator('input[name="password-new"]').fill(NEW_PASSWORD);
      await page.locator('input[name="password-confirm"]').fill(NEW_PASSWORD);
      await page.locator('input[name="password-confirm"]').press('Enter');
      await expect(page, 'the action finished').toHaveURL(/kc_action_status=success/);
      // Keycloak's e-mail listener only mails verified addresses. The same goes for the passkey a new account
      // enrols while signing up: idp-registration.spec.ts ("no Keycloak mail") runs with this listener on.
      expect(await mailsTo(request, email)).toHaveLength(0);
    } finally {
      await kcAdmin.deleteUser(email);
    }
  });

  test('a failed sign-in, several times, sends no mail (it would be a way to spam an address)', async ({ page, request, kcAdmin }) => {
    const email = uniqueEmail('notice-fail');
    await kcAdmin.createUser(email, OLD_PASSWORD);
    await kcAdmin.clearRequiredActions(email);
    try {
      for (let i = 0; i < 3; i++) {
        // Failures closer than the realm's quick_login_check (1 s) lock the account for a minute, and then the
        // sign-in page stops asking for the password: space them out so each one is an ordinary failed password.
        if (i > 0) await new Promise((resolve) => setTimeout(resolve, 1_200));
        await page.goto(authUrl('en'));
        if ((await nextField(page)) === 'username') await submit(page, 'username', email);
        await submit(page, 'password', `wrong-password-${i}`);
        await expect(page.locator('input[name="password"]')).toBeVisible();
      }
      expect(await mailsTo(request, email)).toHaveLength(0);
    } finally {
      await kcAdmin.deleteUser(email);
    }
  });

  test('adding a passkey sends one "passkey added" mail (removing it is the backend notice, see the comment)', async ({ page, request, kcAdmin, browserName }) => {
    test.fixme(browserName !== 'chromium', 'CDP virtual authenticator is Chromium-only');
    const email = uniqueEmail('notice-passkey');
    await kcAdmin.createUser(email, OLD_PASSWORD);
    await kcAdmin.clearRequiredActions(email);
    await kcAdmin.setUserLocale(email, 'en');
    const { cdp, authenticatorId } = await addVirtualAuthenticator(page);
    try {
      await signIn(page, 'en', email, OLD_PASSWORD, '&kc_action=webauthn-register-passwordless');
      await page.locator('#registerWebAuthn').click();
      await expect(page, 'the passkey was registered').toHaveURL(/kc_action_status=success/);
      await expect.poll(async () => (await kcAdmin.credentialTypes(email)).includes('webauthn-passwordless')).toBe(true);

      let mails = await mailsTo(request, email);
      expect(mails.map((m) => m.Subject)).toEqual(['Security notice: your sign-in was changed']);
      expect(mails[0]!.Text).toContain('A passkey was added to your account');
      expectNoSecrets(mails[0]!, await getUserId(email), email);

      // Remove it through the admin API (what the backend does: DELETE /api/users/me/passkeys/:id, ID-D05). Nothing is
      // asserted about a "removed" mail from KEYCLOAK here, on purpose: whether Keycloak announces a credential removed
      // through the admin API is not known, and the realm's delete_credential action (the only path that did) is off by
      // default now. The "passkey removed" notice is the BACKEND's (src/auth/security-notice.ts, notifyPasskeyRemoved) and
      // is covered by backend tests and by real-stack-account.spec.ts, test 1, through Mailpit.
      const credentialId = await credentialIdOf(request, email, 'webauthn-passwordless');
      const removal = await request.delete(`${KEYCLOAK_URL}/admin/realms/${REALM}/users/${await getUserId(email)}/credentials/${credentialId}`, {
        headers: { Authorization: `Bearer ${await masterToken(request)}` },
      });
      expect(removal.status()).toBe(204);
      await expect.poll(async () => (await kcAdmin.credentialTypes(email)).includes('webauthn-passwordless')).toBe(false);
    } finally {
      await cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId }).catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });
});

/** The id of the user's first credential of `type` (master admin API). */
async function credentialIdOf(request: APIRequestContext, email: string, type: string): Promise<string> {
  const token = await masterToken(request);
  const headers = { Authorization: `Bearer ${token}` };
  const users = (await (await request.get(`${KEYCLOAK_URL}/admin/realms/${REALM}/users?email=${encodeURIComponent(email)}&exact=true`, { headers })).json()) as Array<{ id: string }>;
  const creds = (await (await request.get(`${KEYCLOAK_URL}/admin/realms/${REALM}/users/${users[0]!.id}/credentials`, { headers })).json()) as Array<{ id: string; type: string }>;
  const found = creds.find((c) => c.type === type);
  expect(found, `a ${type} credential`).toBeDefined();
  return found!.id;
}
