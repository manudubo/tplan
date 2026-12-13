import { expect, test } from './fixtures/kc-admin';
import type { APIRequestContext, Page } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * PWD-OTP-02a, against a real Keycloak: kc_action=UPDATE_PASSWORD (Keycloak's own password page,
 * used by the password-backup card) asks for a new sign-in when the last one is older than the
 * required action's max_auth_age (Terraform: password_change_max_auth_age, default 120 s).
 *
 * Waiting two minutes would make the suite slow, so the age check is shown at both ends instead:
 * with the configured value a fresh sign-in goes straight to the password page; with max_auth_age
 * = 1 and a sign-in a few seconds old the same request shows the sign-in again first. (CI showed
 * that 0 does not mean "always" within the sign-in's own second: Keycloak asks again only when the
 * sign-in is strictly older than max_auth_age, in whole seconds.) The configured value itself is
 * read back from the admin API. Needs the master admin password file (throwaway Keycloak only).
 */

const KEYCLOAK_URL = (process.env.KEYCLOAK_URL ?? 'http://localhost:8080').replace(/\/+$/, '');
const REALM = process.env.KEYCLOAK_REALM ?? 'japan-trip';
const MASTER_PW_FILE = process.env.KC_MASTER_ADMIN_PASSWORD_FILE ?? '';
const REQUIRE_KC = process.env.CI_KEYCLOAK === '1';
const HAS_ADMIN = !!process.env.KC_ADMIN_CLIENT_ID && !!process.env.KC_ADMIN_CLIENT_SECRET;
const APP_ORIGIN = process.env.E2E_APP_ORIGIN ?? 'https://manudubo.github.io';
const APP_REDIRECT = `${APP_ORIGIN}/tplan/dashboard.html`;
const VERIFIER = 'reauth-test-verifier-value-0000000000000000000000';
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');
const STRONG_PASSWORD = 'Reauth-Test-Pw-2026!';
const ACTION = `${KEYCLOAK_URL}/admin/realms/${REALM}/authentication/required-actions/UPDATE_PASSWORD`;

interface RequiredAction {
  alias: string;
  enabled: boolean;
  defaultAction: boolean;
  config?: Record<string, string>;
}

const authUrl = (extra = '') =>
  `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/auth?client_id=japan-trip-frontend` +
  `&redirect_uri=${encodeURIComponent(APP_REDIRECT)}&response_type=code&scope=openid&ui_locales=en` +
  `&code_challenge=${CHALLENGE}&code_challenge_method=S256${extra}`;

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

test.describe('UPDATE_PASSWORD asks for a new sign-in after max_auth_age (real Keycloak)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.beforeEach(async ({ request }) => {
    const realm = await request.get(`${KEYCLOAK_URL}/realms/${REALM}`, { timeout: 5000 }).catch(() => null);
    const up = !!realm?.ok() && HAS_ADMIN && !!MASTER_PW_FILE;
    test.fixme(!up && !REQUIRE_KC, 'needs Keycloak, KC_ADMIN_CLIENT_ID/SECRET and KC_MASTER_ADMIN_PASSWORD_FILE (throwaway Keycloak)');
    expect(realm?.ok(), `realm ${REALM} at ${KEYCLOAK_URL}`).toBe(true);
    expect(HAS_ADMIN, 'KC_ADMIN_CLIENT_ID/SECRET').toBe(true);
    expect(MASTER_PW_FILE, 'KC_MASTER_ADMIN_PASSWORD_FILE').not.toBe('');
  });

  test('the realm carries max_auth_age = 120 and the action stays enabled, not a default', async ({ request }) => {
    const token = await masterToken(request);
    const res = await request.get(ACTION, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.ok()).toBe(true);
    const action = (await res.json()) as RequiredAction;
    expect(action.enabled).toBe(true);
    expect(action.defaultAction).toBe(false);
    expect(action.config?.['max_auth_age']).toBe('120');
  });

  for (const [label, maxAge, asksAgain, ageMs] of [['120 s: a fresh sign-in goes straight to the password page', '120', false, 0], ['1 s: a sign-in older than 1 s comes back first', '1', true, 2_500]] as const) {
    test(label, async ({ page, request, kcAdmin }) => {
      const username = `reauth-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@local`;
      const token = await masterToken(request);
      const headers = { Authorization: `Bearer ${token}` };
      const before = (await (await request.get(ACTION, { headers })).json()) as RequiredAction;
      await kcAdmin.createUser(username, STRONG_PASSWORD);
      await kcAdmin.clearRequiredActions(username);
      try {
        const put = await request.put(ACTION, { headers, data: { ...before, config: { ...before.config, max_auth_age: maxAge } } });
        expect(put.status(), await put.text()).toBe(204);

        // Never load the real app: answer the redirect target locally.
        await page.route(`${APP_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: 'app' }));
        await page.goto(authUrl());
        await submit(page, 'username', username);
        await submit(page, 'password', STRONG_PASSWORD);
        await expect(page).toHaveURL(/code=/);
        const signedInAt = Date.now();

        // Keycloak compares the sign-in age with max_auth_age in whole seconds and asks again only when
        // it is strictly older (0 is therefore not "always" within the same second), so let it age.
        await expect.poll(() => Date.now() - signedInAt, { timeout: 10_000 }).toBeGreaterThanOrEqual(ageMs);

        // The same browser session now asks Keycloak to run the action, as the app does.
        await page.goto(authUrl('&kc_action=UPDATE_PASSWORD'));
        const newPassword = page.locator('input[name="password-new"]');
        const signInFields = page.locator('input[name="username"], input[name="password"]');
        // What the page is, with enough detail in the failure message to see what else it showed.
        const pageState = async (): Promise<string> => {
          if (await newPassword.count()) return 'new-password';
          if (await signInFields.count()) return 'sign-in';
          const text = await page.locator('body').innerText().catch(() => '');
          return `other ${page.url()} :: ${text.replace(/\s+/g, ' ').slice(0, 300)}`;
        };
        // Keycloak serves the sign-in from the required-action URL itself, so the page content
        // (a sign-in field vs the new-password field) tells the two apart, not the URL.
        await expect.poll(pageState, { timeout: 15_000 }).toBe(asksAgain ? 'sign-in' : 'new-password');
        if (asksAgain) {
          // Finish the sign-in with whatever step this realm offers first (username, then password).
          if (await page.locator('input[name="username"]').count()) await submit(page, 'username', username);
          if (await page.locator('input[name="password"]').count()) await submit(page, 'password', STRONG_PASSWORD);
          await expect(newPassword).toBeVisible({ timeout: 15_000 });
        }
      } finally {
        await request.put(ACTION, { headers, data: before });
        await kcAdmin.deleteUser(username);
      }
    });
  }
});
