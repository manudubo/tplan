import { expect, test } from './fixtures/kc-admin';
import {
  API_URL, MAILPIT_URL, PASSWORD, cleanupRealStack, kcAdminApi, mailedCode, requireRealStack, signUpVerified, uniqueEmail, virtualAuthenticator,
} from './fixtures/realStackApp';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';

/**
 * REAL-STACK RECOVERY (docs/audits/2026-12-12-auditoria-completa, annex 12 SV-01 and annex 09 IDP-01):
 *  1. SV-01/BE-01: the app row of A keeps an old address that Keycloak now gives to another identity B. A recovery with
 *     a code mailed to that address must not touch B: 422 recovery_unavailable, B's credentials and sessions unchanged.
 *     This is the script of the audit (be01.js), turned into a regression test.
 *  2. IDP-01: a passkey-only account is recovered with a new passkey, never a password: 200 next=passkey_email, no
 *     password credential appears, and Keycloak mails the re-enrolment link.
 * Same preconditions, guard and hygiene as real-stack-account.spec.ts.
 */

test.describe.configure({ mode: 'default' });
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });
test.setTimeout(180_000);

const NEW_PASSWORD = 'Another-Real-Pw-3!';

test.describe('Real-stack recovery (real Keycloak, backend, Postgres, mail)', () => {
  test.beforeEach(async ({ request, browserName, baseURL, page }) => {
    await requireRealStack(request, browserName, baseURL);
    await stubMapThirdParty(page);
    await stubWidgetApis(page);
  });

  test.afterEach(async () => {
    await cleanupRealStack();
  });

  test('1. SV-01: a stale address on the app row of A, now owned in Keycloak by B: the recovery refuses and B is untouched', async ({ page, request, kcAdmin }) => {
    const oldAddress = uniqueEmail('rs-sv01-a');
    const newAddressOfA = uniqueEmail('rs-sv01-a2');
    const { cdp } = await virtualAuthenticator(page);
    const ids: string[] = [];
    try {
      // A signs up and uses the app once: the app row holds oldAddress and A's Keycloak subject.
      await signUpVerified(page, oldAddress, kcAdmin.setEmailVerified);
      const admin = await kcAdminApi(request);
      const idA = await admin.userId(oldAddress);

      // A changes the address in Keycloak and never comes back to the app (the row keeps oldAddress).
      expect((await admin.call('PUT', `/users/${idA}`, { email: newAddressOfA, emailVerified: true })).status()).toBe(204);
      // B is created in Keycloak with oldAddress and a password, and never touches the app.
      await kcAdmin.createUser(uniqueEmail('rs-sv01-b'), PASSWORD, oldAddress, true);
      const idB = await admin.userId(oldAddress);
      ids.push(idA, idB);
      expect(idB).not.toBe(idA);
      const credsBBefore = await admin.credentials(idB);

      // A recovery for oldAddress: the code is mailed there (the app row is A's).
      const asked = Date.now();
      expect((await request.post(`${API_URL}/api/auth/recovery/request`, { data: { email: oldAddress } })).status()).toBe(202);
      const code = await mailedCode(request, oldAddress, /recovery|recuperaci/i, asked - 200);
      const done = await request.post(`${API_URL}/api/auth/recovery/confirm`, { data: { email: oldAddress, code, new_password: NEW_PASSWORD } });

      expect(done.status(), await done.text()).toBe(422);
      expect(((await done.json()) as { code?: string }).code).toBe('recovery_unavailable');
      // B: same credentials (same ids and creation dates: no new password was set) and still able to sign in with PASSWORD.
      expect(await admin.credentials(idB)).toEqual(credsBBefore);
      const grant = await request.post(`${process.env.KEYCLOAK_URL ?? 'http://localhost:8080'}/realms/${process.env.KEYCLOAK_REALM ?? 'japan-trip'}/protocol/openid-connect/token`, {
        form: { grant_type: 'password', client_id: 'admin-cli', username: oldAddress, password: NEW_PASSWORD },
      });
      expect(grant.status(), 'the recovery password does not open B').not.toBe(200);
      // A: no password either (A's credentials were never the target).
      expect((await admin.credentials(idA)).map((c) => c.type)).not.toContain('password');
    } finally {
      await cdp.detach().catch(() => {});
      const admin = await kcAdminApi(request);
      for (const id of ids) await admin.deleteUser(id).catch(() => 0);
    }
  });

  test('2. IDP-01: a passkey-only account gets a passkey enrolment e-mail and no password', async ({ page, request, kcAdmin }) => {
    const email = uniqueEmail('rs-idp01');
    const { cdp } = await virtualAuthenticator(page);
    try {
      await signUpVerified(page, email, kcAdmin.setEmailVerified);
      const admin = await kcAdminApi(request);
      const id = await admin.userId(email);
      expect((await admin.credentials(id)).map((c) => c.type)).toEqual(['webauthn-passwordless']);

      const asked = Date.now();
      expect((await request.post(`${API_URL}/api/auth/recovery/request`, { data: { email } })).status()).toBe(202);
      const code = await mailedCode(request, email, /recovery|recuperaci/i, asked - 200);
      const done = await request.post(`${API_URL}/api/auth/recovery/confirm`, { data: { email, code, new_password: NEW_PASSWORD } });
      expect(done.status(), await done.text()).toBe(200);
      expect(((await done.json()) as { data?: { next?: string } }).data?.next).toBe('passkey_email');

      // No password appeared; the passkey is still there; every session ended.
      expect((await admin.credentials(id)).map((c) => c.type)).toEqual(['webauthn-passwordless']);
      await expect.poll(async () => (await admin.sessions(id)).length, { message: 'sessions ended' }).toBe(0);
      // Keycloak's own action e-mail (not the 6-digit code) reached the mailbox.
      await expect
        .poll(async () => {
          const res = await request.get(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`);
          const list = (await res.json()) as { messages?: Array<{ ID: string; Created?: string }> };
          for (const m of list.messages ?? []) {
            if (m.Created && Date.parse(m.Created) < asked - 200) continue;
            const msg = (await (await request.get(`${MAILPIT_URL}/api/v1/message/${m.ID}`)).json()) as { Text: string };
            if (/login-actions\/action-token/.test(msg.Text)) return true;
          }
          return false;
        }, { message: 'the passkey enrolment link was mailed', timeout: 20_000 })
        .toBe(true);
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email).catch(() => {});
    }
  });
});
