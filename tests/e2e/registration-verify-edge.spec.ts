import { expect, test } from './fixtures/kc-admin';
import { probe, probeReport } from './fixtures/probe';
import type { CDPSession, Page } from '@playwright/test';
import crypto from 'node:crypto';

/**
 * REG-07, the two cases the registration-integration spec left unobserved on the real stack:
 *
 *   1. an EXPIRED sign-up code (the 10-minute TTL is back-dated in Postgres, as otp.spec.ts does):
 *      the real backend answers 400 otp_not_found, the screen says the code expired, "resend" is
 *      offered and a new mailed code unlocks the app;
 *   2. a DOUBLE submit: the same code sent twice from one screen (the UI sends one request), and
 *      twice at once from two clients (the server lets exactly one confirm win and never answers 5xx).
 *
 * Same stack as registration-integration.spec.ts (Keycloak + Mailpit from keycloak-flow.sh; backend,
 * Postgres and the built frontend from registration-stack.sh, which also writes POSTGRES_URL).
 *   E2E_REGISTRATION_APP_URL   origin the frontend is served on (default http://localhost:5173, the
 *                              redirect URI the realm registers)
 * Runs when E2E_API_URL answers; fixme otherwise. CI_BACKEND=1 makes every precondition required.
 */

const MAILPIT_URL = process.env.MAILPIT_URL ?? 'http://localhost:8025';
const API_URL = process.env.E2E_API_URL ?? '';
const APP_URL = (process.env.E2E_REGISTRATION_APP_URL ?? 'http://localhost:5173').replace(/\/+$/, '');
const REQUIRE_BACKEND = process.env.CI_BACKEND === '1';

test.describe.configure({ mode: 'serial' });
test.use({ baseURL: `${APP_URL}/tplan/`, storageState: { cookies: [], origins: [] } });

const emailOf = (prefix: string) => `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@example.test`;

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

/** A 6-digit code mailed to `email` (subject matches) that is not `except`; polls Mailpit, no sleeps. */
async function mailedCode(page: Page, email: string, except = '', timeout = 20_000): Promise<string> {
  let code = '';
  await expect
    .poll(async () => {
      const res = await page.request.get(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`);
      const list = (await res.json()) as { messages?: Array<{ ID: string; Subject: string }> };
      for (const hit of (list.messages ?? []).filter((m) => /confirm|confirmar/i.test(m.Subject))) {
        const msg = (await (await page.request.get(`${MAILPIT_URL}/api/v1/message/${hit.ID}`)).json()) as { Text: string };
        const found = msg.Text.match(/^(\d{6})$/m)?.[1] ?? '';
        if (found && found !== except) {
          code = found;
          return true;
        }
      }
      return false;
    }, { message: `a code mailed to ${email}${except ? ' other than the first' : ''}`, timeout })
    .toBe(true);
  return code;
}

/** Landing → Sign up → registration form → passkey enrolment → back in the app (verify screen). */
async function signUp(page: Page, email: string): Promise<void> {
  await page.goto('');
  // The landing has ONE primary action, in the hero (the top bar no longer repeats Sign up).
  await page.locator('#landing-signup-btn').click();
  await expect(page.locator('#kc-register-form')).toBeVisible();
  await page.locator('input[name="email"]').fill(email);
  await page.locator('#kc-register-form [type="submit"]').click();
  await page.locator('#registerWebAuthn').click();
  await page.waitForURL(/\/tplan\/dashboard\.html/);
}

const verifyScreen = (page: Page) => ({
  heading: page.getByRole('heading', { name: 'Verify your email' }),
  digits: page.locator('.code-input-digit'),
  error: page.locator('#verify-email-error'),
  resend: page.locator('#verify-email-resend'),
});

test.describe('Sign-up code edge cases (real Keycloak, backend, Postgres, Mailpit)', () => {
  test.beforeEach(async ({ request, browserName }) => {
    test.fixme(browserName !== 'chromium', 'CDP virtual authenticator is Chromium-only');
    // The shared probe (3 tries of 5 s): the one-shot request this used to be failed once with `undefined` on a loaded host.
    const health = API_URL ? await probe(request, `${API_URL}/api/health`) : null;
    const app = await probe(request, `${APP_URL}/tplan/dashboard.html`);
    const up = !!health?.ok() && !!app?.ok();
    test.fixme(!up && !REQUIRE_BACKEND, 'needs the backend (E2E_API_URL) and the built frontend (scripts/ci/registration-stack.sh)');
    test.fixme(!process.env.POSTGRES_URL && !REQUIRE_BACKEND, 'needs POSTGRES_URL (written by scripts/ci/registration-stack.sh) to back-date the code');
    expect(health?.ok(), `backend: ${API_URL ? probeReport(`${API_URL}/api/health`) : '(E2E_API_URL unset)'}`).toBe(true);
    expect(app?.ok(), `frontend preview: ${probeReport(`${APP_URL}/tplan/dashboard.html`)}`).toBe(true);
    expect(process.env.POSTGRES_URL, 'POSTGRES_URL').toBeTruthy();
  });

  test('an expired code: 400 otp_not_found, "expired" message, resend offered, the new code unlocks the app', async ({ page, kcAdmin }) => {
    test.setTimeout(180_000);
    const email = emailOf('ui-expired');
    const cdp = await virtualAuthenticator(page);
    try {
      await signUp(page, email);
      const v = verifyScreen(page);
      await expect(v.heading).toBeVisible();
      const first = await mailedCode(page, email);

      // The 10-minute TTL has run out (back-dated in the database, the way otp.spec.ts does).
      await kcAdmin.expireOtpCodes(email);
      const [expired] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/email-verify/confirm')),
        page.keyboard.type(first),
      ]);
      expect(expired.status()).toBe(400);
      expect(await expired.json()).toMatchObject({ success: false, error: 'otp_not_found' });
      await expect(v.error).toHaveText('That code has expired. Request a new one.');
      await expect(v.heading).toBeVisible();
      await expect(v.digits.first()).toHaveValue('');

      // Resend waits out the client cooldown (60 s from the first mail), then asks for a new code.
      await expect(v.resend).toBeEnabled({ timeout: 75_000 });
      const [resent] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/email-verify/request')),
        v.resend.click(),
      ]);
      expect(resent.status()).toBe(201);
      const second = await mailedCode(page, email, first);
      expect(second).not.toBe(first);

      const [ok] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/email-verify/confirm')),
        page.keyboard.type(second),
      ]);
      expect(ok.status()).toBe(200);
      await expect(v.heading).toBeHidden();
      // SV-05: sign-up by e-mail has no name and the address is no longer shown as one, so the title may stand in for the greeting.
      await expect(page.locator('#dashboard-greeting')).toHaveText(/Hello|My Trips/);
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  test('double submit from one screen sends one confirm request and unlocks the app once', async ({ page, kcAdmin }) => {
    const email = emailOf('ui-double');
    const cdp = await virtualAuthenticator(page);
    try {
      await signUp(page, email);
      const v = verifyScreen(page);
      await expect(v.heading).toBeVisible();
      const code = await mailedCode(page, email);

      const confirms: number[] = [];
      page.on('response', (r) => {
        if (r.url().endsWith('/email-verify/confirm')) confirms.push(r.status());
      });
      // The sixth digit submits by itself; two more submits (button / Enter) land while it is in flight.
      await page.keyboard.type(code);
      await page.evaluate(() => {
        const form = document.querySelector<HTMLFormElement>('#verify-email form');
        form?.requestSubmit();
        form?.requestSubmit();
      });
      await expect(v.heading).toBeHidden();
      // SV-05: sign-up by e-mail has no name and the address is no longer shown as one, so the title may stand in for the greeting.
      await expect(page.locator('#dashboard-greeting')).toHaveText(/Hello|My Trips/);
      expect(confirms).toEqual([200]);
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  test('the same code confirmed twice at once from two clients: no 5xx, a winner, the account is unlocked', async ({ page, kcAdmin }) => {
    const email = emailOf('ui-race');
    const cdp = await virtualAuthenticator(page);
    try {
      let bearer = '';
      page.on('request', (r) => {
        if (r.url().endsWith('/email-verify/request')) bearer = r.headers()['authorization'] ?? bearer;
      });
      await signUp(page, email);
      const v = verifyScreen(page);
      await expect(v.heading).toBeVisible();
      const code = await mailedCode(page, email);
      await expect.poll(() => bearer).toMatch(/^Bearer /);

      // Not typed into the screen: two API clients (two tabs / a retry after a timeout) race.
      const confirm = () =>
        page.request.post(`${API_URL}/api/auth/email-verify/confirm`, { headers: { authorization: bearer }, data: { code } });
      const answers = await Promise.all([confirm(), confirm()]);
      const statuses = answers.map((a) => a.status()).sort();
      expect(statuses.filter((s) => s >= 500), `statuses ${statuses.join(',')}`).toEqual([]);
      expect(statuses).toContain(200);
      for (const s of statuses) expect([200, 400, 429]).toContain(s);

      // A reload gets a token that says the address is verified: straight into the app, no verify screen.
      await page.reload();
      // SV-05: sign-up by e-mail has no name and the address is no longer shown as one, so the title may stand in for the greeting.
      await expect(page.locator('#dashboard-greeting')).toHaveText(/Hello|My Trips/);
      await expect(v.heading).toHaveCount(0);
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });
});
