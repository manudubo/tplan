import { expect, test } from './fixtures/kc-admin';
import { APP_ORIGIN, authorizeUrl, signIn } from './fixtures/realStack';
import {
  API_URL, MAILPIT_URL, NOTICE, PASSWORD, claimsOf, cleanupRealStack, auth, bearerOf, kcAdminApi, mailedCode, requireRealStack, sidOf, signInWithPassword,
  signUp, signUpVerified, trackApi, trackBearer, trackRefreshes, uniqueEmail, virtualAuthenticator, withRealm, withoutWebAuthn, newBrowserContext,
} from './fixtures/realStackApp';
import type { Api } from './fixtures/realStackApp';
import { stubMapThirdParty, stubWidgetApis } from './fixtures/mockThirdParty';

/**
 * REAL-STACK ACCOUNT LIFECYCLE: the profile page (passkeys: list, add, remove), the password change with a mailed
 * code, what the admin API does to a live session (reset a password, remove a credential), and the cross-system
 * scenarios of docs/audits/2026-10-15-identity-deep.md and 2026-10-16-real-identity-validation.md run against the
 * REAL Keycloak, backend, Postgres and mail (the local sink or Mailpit). Same preconditions, guard, users and hygiene
 * as real-stack-sessions.spec.ts. A test that pins behaviour the audit calls wrong says so with a `known-gap`
 * annotation and the finding id (docs/design/REAL-STACK-COVERAGE.md, section "Findings"): flip it when it is fixed.
 */

test.describe.configure({ mode: 'default' });
test.use({ storageState: { cookies: [], origins: [] }, serviceWorkers: 'block' });
test.setTimeout(180_000);

const NEW_PASSWORD = 'Another-Real-Pw-2!';

test.describe('Real-stack account lifecycle (real Keycloak, backend, Postgres, mail; built frontend)', () => {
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
  // 1. Profile: passkeys
  // ------------------------------------------------------------------------
  test('1. profile passkeys: the list is what Keycloak holds, "Add" enrols a second one, "Delete" removes one through the backend, the server refuses the last; the direct Keycloak link no longer removes the last one (action off)', async ({ page, request, kcAdmin }) => {
    const email = uniqueEmail('rs-pk');
    const first = await virtualAuthenticator(page);
    try {
      await signUpVerified(page, email, kcAdmin.setEmailVerified);
      const admin = await kcAdminApi(request);
      const userId = await admin.userId(email);
      const passkeys = async () => (await admin.credentials(userId)).filter((c) => c.type === 'webauthn-passwordless');
      const items = page.locator('#passkey-list .passkey-item');

      await page.goto('profile.html');
      await expect(items).toHaveCount(1);
      expect(await passkeys()).toHaveLength(1);
      await expect(page.locator('#profile-email')).toHaveText(email);

      // Add: Keycloak's registration page (a new device: the first authenticator is replaced, or its credential would be excluded).
      await first.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: first.authenticatorId });
      await virtualAuthenticator(page);
      await page.locator('#btn-add-passkey').click();
      await expect(page.locator('#registerWebAuthn')).toBeEnabled();
      await page.locator('#registerWebAuthn').click();
      await page.waitForURL(/\/tplan\/profile\.html/);
      await expect(items).toHaveCount(2);
      expect(await passkeys()).toHaveLength(2);

      // Delete one (ID-D05): the app's confirmation, then DELETE /api/users/me/passkeys/:id through the backend, which
      // lists the credentials in Keycloak and removes this one. The sign-in is seconds old, so no second sign-in is asked
      // (a stale one would send the person through prompt=login and the page would finish the delete on return).
      const before = (await passkeys()).map((c) => c.id);
      await items.first().locator('[data-passkey-delete]').click();
      await expect(page.locator('#passkey-delete-overlay')).toBeVisible();
      await page.locator('#passkey-delete-confirm').click();
      await expect(page.locator('#passkey-status')).toHaveText('Passkey deleted.', { timeout: 20_000 });
      await expect(items).toHaveCount(1, { timeout: 20_000 });
      const left = await passkeys();
      expect(left).toHaveLength(1);
      expect(before).toContain(left[0]!.id);

      // The last passkey of a passkey-only account: the SERVER refuses (409 last_passkey), the app then offers "register
      // another first" and the credential is still in Keycloak.
      await items.first().locator('[data-passkey-delete]').click();
      await page.locator('#passkey-delete-confirm').click();
      await expect(page.locator('#passkey-delete-overlay')).toContainText('You must register another passkey');
      await expect(page.locator('#passkey-delete-confirm')).toBeHidden();
      expect(await passkeys()).toHaveLength(1);
      await page.keyboard.press('Escape');

      // The direct Keycloak link (audit ID-D05, F7), as a hand-made link or a stale tab would send it. The CI realm is applied with
      // delete_credential_action_enabled = false (the default of terraform/keycloak/delete-credential.tf; scripts/ci/keycloak-flow.sh
      // sets it explicitly), so the action is off. What Keycloak shows for a disabled action (an error page, or the login continuing)
      // is NOT asserted: the only thing that matters is that the last passkey is still there.
      const lastId = left[0]!.id;
      const action = new URL(authorizeUrl({ redirectUri: `${APP_ORIGIN}/tplan/profile.html` }));
      action.searchParams.set('kc_action', `delete_credential:${lastId}`);
      await page.goto(action.toString()).catch(() => undefined);
      const confirm = page.getByRole('button', { name: 'Confirm deletion' });
      await confirm.waitFor({ timeout: 5_000 }).then(() => confirm.click(), () => undefined);
      await page.waitForLoadState('load').catch(() => undefined);
      for (let round = 0; round < 6; round++) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(await passkeys(), 'the realm action is off: the direct link cannot remove the last passkey').toHaveLength(1);
      }
      expect((await passkeys())[0]!.id).toBe(lastId);
    } finally {
      await first.cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 1b. DELETE /api/users/me/passkeys/:id against the real backend, Keycloak admin API and Mailpit (ID-D05)
  // ------------------------------------------------------------------------
  test('1b. deleting a passkey through the backend API: 200 and one is left, the last of a passkey-only account is 409 last_passkey and stays, and the owner is mailed "a passkey was removed"', async ({ page, request, kcAdmin }) => {
    const email = uniqueEmail('rs-pkapi');
    const first = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    try {
      await signUpVerified(page, email, kcAdmin.setEmailVerified);
      const admin = await kcAdminApi(request);
      const userId = await admin.userId(email);
      const passkeys = async () => (await admin.credentials(userId)).filter((c) => c.type === 'webauthn-passwordless');

      // A second passkey (a new device), as in test 1.
      await page.goto('profile.html');
      await expect(page.locator('#passkey-list .passkey-item')).toHaveCount(1);
      await first.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: first.authenticatorId });
      await virtualAuthenticator(page);
      await page.locator('#btn-add-passkey').click();
      await expect(page.locator('#registerWebAuthn')).toBeEnabled();
      await page.locator('#registerWebAuthn').click();
      await page.waitForURL(/\/tplan\/profile\.html/);
      await expect(page.locator('#passkey-list .passkey-item')).toHaveCount(2);
      const [one, two] = await passkeys();

      // The token is the one of the sign-in that just happened (the sign-up above): well inside the 300 s the route asks for.
      // The stale case (403 reauth_required, then prompt=login) is covered by the backend tests and by the mocked profile spec;
      // a real prompt=login is the same assumption as the account deletion's (account-delete.spec.ts).
      const token = await bearerOf(bearer);
      expect(Date.now() / 1000 - (claimsOf(token)['auth_time'] as number), 'the token carries a recent auth_time').toBeLessThan(250);
      const headers = { ...auth(token), 'Accept-Language': 'en' };
      const url = (id: string) => `${API_URL}/api/users/me/passkeys/${id}`;

      const removed = await request.delete(url(one!.id), { headers });
      expect(removed.status(), await removed.text()).toBe(200);
      // Since 7ed96b10 the answer also names the WebAuthn id of the removed passkey (users.ts, for the Signal API):
      // it must be the one Keycloak holds for that credential, re-encoded as base64url without padding.
      const webauthnId = Buffer.from(
        String((JSON.parse(one!.credentialData ?? '{}') as { credentialId?: string }).credentialId).replace(/-/g, '+').replace(/_/g, '/'),
        'base64',
      ).toString('base64url');
      expect(((await removed.json()) as Api<{ remaining: number; credentialId?: string }>).data).toEqual({ remaining: 1, credentialId: webauthnId });
      expect((await passkeys()).map((c) => c.id)).toEqual([two!.id]);

      // The last passkey of an account with no password: the server refuses and the credential stays.
      expect((await admin.credentials(userId)).some((c) => c.type === 'password')).toBe(false);
      const refused = await request.delete(url(two!.id), { headers });
      expect(refused.status()).toBe(409);
      expect(((await refused.json()) as Api).code).toBe('last_passkey');
      expect((await passkeys()).map((c) => c.id)).toEqual([two!.id]);

      // An id that is not a passkey of this user is a 404, whatever it is.
      expect((await request.delete(url('00000000-0000-4000-8000-000000000000'), { headers })).status()).toBe(404);

      // The owner is told, by the backend (Keycloak is not known to announce a credential removed through the admin API).
      // Asserted: AT LEAST one mail to the owner whose subject says a passkey was removed, and none that carries a credential id.
      // How many arrive (one from the backend; a second from Keycloak if its listener also fires) is recorded as an annotation.
      let removedMails: Array<{ Subject: string; Text: string }> = [];
      await expect.poll(async () => {
        const res = await request.get(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:"${email}"`)}`);
        const list = (await res.json()) as { messages?: Array<{ ID: string; Subject: string }> };
        const hits = (list.messages ?? []).filter((m) => /passkey was removed|sign-in method was removed/i.test(m.Subject));
        removedMails = [];
        for (const m of hits) removedMails.push((await (await request.get(`${MAILPIT_URL}/api/v1/message/${m.ID}`)).json()) as { Subject: string; Text: string });
        return removedMails.length;
      }, { message: 'a "passkey removed" mail to the owner', timeout: 20_000 }).toBeGreaterThanOrEqual(1);
      expect(removedMails.some((m) => /A passkey was removed from your/.test(m.Subject)), 'the backend notice').toBe(true);
      for (const m of removedMails) expect(`${m.Subject}\n${m.Text}`).not.toContain(one!.id);
      test.info().annotations.push({ type: 'observed', description: `"passkey removed" mails received after one delete through the admin API: ${removedMails.length} (${removedMails.map((m) => m.Subject).join(' | ')})` });
    } finally {
      await first.cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 2. Password change with a mailed code
  // ------------------------------------------------------------------------
  test('2. password change (mailed code): a wrong code is refused, the right code sets the password in Keycloak, the other device is signed out and this one stays', async ({ page, browser, request, kcAdmin }) => {
    const email = uniqueEmail('rs-pwd');
    const { cdp } = await virtualAuthenticator(page);
    const bearerA = trackBearer(page);
    const api = trackApi(page);
    const deviceB = await newBrowserContext(browser);
    try {
      await withRealm(request, { accessTokenLifespan: 12 }, async () => {
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const admin = await kcAdminApi(request);
        const userId = await admin.userId(email);
        expect(await admin.setPassword(userId, PASSWORD)).toBe(204);
        const before = (await admin.credentials(userId)).find((c) => c.type === 'password')!;

        // Device B: the same user on another browser, signed in with the password.
        const pageB = await deviceB.newPage();
        await stubMapThirdParty(pageB);
        await stubWidgetApis(pageB);
        await withoutWebAuthn(pageB);
        const bearerB = trackBearer(pageB);
        await signInWithPassword(pageB, email, PASSWORD);
        const sidA = sidOf(await bearerOf(bearerA));
        const sidB = sidOf(await bearerOf(bearerB));
        await expect.poll(async () => (await admin.sessions(userId)).map((s) => s.id).sort()).toEqual([sidA, sidB].sort());

        // Device A: profile -> Change password -> the code arrives by mail.
        await page.goto('profile.html');
        await expect(page.locator('#profile-email')).toHaveText(email);
        const asked = Date.now();
        await page.locator('#btn-change-password').click();
        const dialog = page.getByRole('dialog', { name: /password/i });
        // Say where the page is if the dialog does not open (e.g. a re-authentication redirect instead).
        await expect(dialog).toBeVisible().catch(async (err) => {
          const text = await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '(no body)');
          throw new Error(`password dialog not shown; page at ${page.url()}\n${text.slice(0, 500)}\n${String(err).split('\n')[0]}`);
        });
        const code = await mailedCode(request, email, /c[oó]digo|code/i, asked - 200);
        const fields = {
          code: page.getByLabel('6-digit code'),
          password: page.getByLabel('New password', { exact: true }),
          confirm: page.getByLabel('Confirm new password'),
          submit: dialog.getByRole('button', { name: /change password|set password/i }).last(),
        };

        // A wrong code is refused by the real API (400 invalid_code), nothing changes.
        const wrong = code === '000000' ? '111111' : '000000';
        await fields.code.fill(wrong);
        await fields.password.fill(NEW_PASSWORD);
        await fields.confirm.fill(NEW_PASSWORD);
        const refused = page.waitForResponse((r) => r.url().endsWith('/api/auth/password-change/confirm'));
        await fields.submit.click();
        expect((await refused).status()).toBe(400);
        expect(((await (await refused).json()) as Api).error).toBe('invalid_code');
        expect((await admin.credentials(userId)).find((c) => c.type === 'password')!.createdDate).toBe(before.createdDate);
        expect((await admin.sessions(userId)).length, 'a refused code ends nothing').toBe(2);

        // The right code: 200, the toast, a new password credential.
        await fields.code.fill(code);
        const accepted = page.waitForResponse((r) => r.url().endsWith('/api/auth/password-change/confirm'));
        await fields.submit.click();
        expect((await accepted).status()).toBe(200);
        await expect(page.getByRole('region', { name: 'Notifications' }).getByText('Password changed.')).toBeVisible();
        const after = (await admin.credentials(userId)).find((c) => c.type === 'password')!;
        expect(after.createdDate!, 'Keycloak replaced the password (same credential, new creation time)').toBeGreaterThan(before.createdDate!);

        // This device keeps its session, the other one lost its own.
        await expect.poll(async () => (await admin.sessions(userId)).map((s) => s.id), { message: 'only the session that changed the password is left' }).toEqual([sidA]);
        await expect(page.locator(NOTICE)).toHaveCount(0);
        const noticeB = pageB.locator(NOTICE);
        await expect(noticeB).toBeVisible({ timeout: 45_000 });
        await expect(noticeB).toContainText('Your session ended. Sign in to continue.');
        expect(api.filter((c) => c.status === 401), 'device A was never refused').toEqual([]);

        // The new password is the one that works now: a fresh sign-in through Keycloak with it succeeds.
        await kcAdmin.moveCredentialFirst(email, 'password');
        const fresh = await signIn(browser, email, NEW_PASSWORD);
        expect(fresh.tokens.access_token).toBeTruthy();
        await fresh.context.close();
      });
    } finally {
      await deviceB.close();
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 3. The admin changes credentials under a live session
  // ------------------------------------------------------------------------
  test('3. the admin resets the password and removes a passkey while the user is signed in: the session lives on (refresh 200, API 200); the removed passkey is gone from the profile', async ({ page, request, kcAdmin }) => {
    const email = uniqueEmail('rs-cred');
    const { cdp } = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    const refreshes = trackRefreshes(page);
    try {
      await withRealm(request, { accessTokenLifespan: 12 }, async () => {
        await signUpVerified(page, email, kcAdmin.setEmailVerified);
        const admin = await kcAdminApi(request);
        const userId = await admin.userId(email);
        expect(await admin.setPassword(userId, PASSWORD)).toBe(204);
        const passkey = (await admin.credentials(userId)).find((c) => c.type === 'webauthn-passwordless')!;
        expect(await admin.deleteCredential(userId, passkey.id)).toBe(204);
        expect((await admin.credentials(userId)).map((c) => c.type)).toEqual(['password']);

        // Neither action ends a session (docs/design/SESSION-MANAGEMENT.md section 3): refreshes keep answering 200.
        await expect.poll(() => refreshes.length, { message: 'two refreshes after the admin changed the credentials', timeout: 60_000 }).toBeGreaterThanOrEqual(2);
        expect(refreshes.every((s) => s === 200), `refreshes: ${refreshes.join(',')}`).toBe(true);
        await expect(page.locator(NOTICE)).toHaveCount(0);
        await page.goto('profile.html');
        await expect(page.locator('#passkey-list .passkey-item')).toHaveCount(0);
        await expect(page.locator('#passkey-list')).toContainText("You don't have any passkeys");
        const res = await request.get(`${API_URL}/api/trips`, { headers: auth(await bearerOf(bearer)) });
        expect(res.status()).toBe(200);
        expect((await admin.sessions(userId)).length).toBe(1);
      });
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 4. Audit RI-01: a token issued before the account recovery
  // ------------------------------------------------------------------------
  test('4. account recovery of a never-verified account (RI-01): the passkey and the refresh are gone, the OLD access token is gated before and refused (401 token_revoked) after', async ({ page, browser, request, kcAdmin }) => {
    const email = uniqueEmail('rs-ri01');
    const { cdp } = await virtualAuthenticator(page);
    const bearer = trackBearer(page);
    try {
      await signUp(page, email); // not verified: the address is not proven
      const admin = await kcAdminApi(request);
      const userId = await admin.userId(email);
      const old = await bearerOf(bearer);
      expect((await request.get(`${API_URL}/api/trips`, { headers: auth(old) })).status(), 'gated before the recovery').toBe(403);

      // The backend compares whole seconds (a token minted in the second of the recovery is not refused, by design):
      // let the old token be a second older than the recovery, as a squatter's session would be.
      const iat = claimsOf(old)['iat'] as number;
      await expect.poll(() => Date.now() / 1000 >= iat + 2, { message: 'the old token is at least two seconds old' }).toBe(true);

      // The mailbox owner recovers the account with a mailed code (the API the recover.html page uses).
      const asked = Date.now();
      expect((await request.post(`${API_URL}/api/auth/recovery/request`, { data: { email } })).status()).toBe(202);
      const code = await mailedCode(request, email, /recovery|recuperaci/i, asked - 200);
      const done = await request.post(`${API_URL}/api/auth/recovery/confirm`, { data: { email, code, new_password: NEW_PASSWORD } });
      expect(done.status(), await done.text()).toBe(200);
      expect((await admin.credentials(userId)).map((c) => c.type), 'only the new password is left').toEqual(['password']);
      await expect.poll(async () => (await admin.sessions(userId)).length, { message: 'the old session was ended' }).toBe(0);

      // The access token issued BEFORE is still a valid signature, and the recovery has just made the account "verified": the
      // API must not let that old context inherit the new guarantee (audit RI-01, found open on the real stack at 914441c and
      // closed by the security epoch of PR #48: users.tokens_valid_after, answered 401 token_revoked).
      const after = await request.get(`${API_URL}/api/trips`, { headers: auth(old) });
      expect(after.status(), await after.text()).toBe(401);
      expect(((await after.json()) as Api).code).toBe('token_revoked');
      // The person who recovered signs in with the new password and gets in.
      const fresh = await signIn(browser, email, NEW_PASSWORD);
      expect((await request.get(`${API_URL}/api/trips`, { headers: auth(fresh.tokens.access_token) })).status()).toBe(200);
      await fresh.context.close();
    } finally {
      await cdp.detach().catch(() => {});
      await kcAdmin.deleteUser(email);
    }
  });

  // ------------------------------------------------------------------------
  // 5. Audit ID-D01: the e-mail changes in Keycloak, an older token arrives later
  // ------------------------------------------------------------------------
  test('5. e-mail changed in Keycloak (A to B): the app follows with the new token; an older token still valid puts A back (ID-D01), and the new token puts B again', async ({ browser, request, kcAdmin }) => {
    const emailA = uniqueEmail('rs-mail-a');
    const emailB = uniqueEmail('rs-mail-b');
    let one: Awaited<ReturnType<typeof signIn>> | undefined;
    let two: Awaited<ReturnType<typeof signIn>> | undefined;
    try {
      await kcAdmin.createUser(emailA, PASSWORD);
      await kcAdmin.clearRequiredActions(emailA);
      const admin = await kcAdminApi(request);
      const userId = await admin.userId(emailA);
      const me = async (token: string) => ((await (await request.get(`${API_URL}/api/users/me`, { headers: auth(token) })).json()) as Api<{ email: string }>).data!.email;

      one = await signIn(browser, emailA, PASSWORD);
      expect(await me(one.tokens.access_token)).toBe(emailA);
      // `iat` has a one-second resolution: let the second turn over so the new token is issued strictly later than A
      // (two tokens of the same second cannot be told apart, which is documented on refreshProfile).
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect((await admin.call('PUT', `/users/${userId}`, { email: emailB, emailVerified: true })).status()).toBe(204);
      two = await signIn(browser, emailB, PASSWORD); // the username follows the e-mail: the token now carries B
      expect(await me(two.tokens.access_token)).toBe(emailB);

      // The first token is still valid for its lifetime: the app trusts whatever claim arrives last.
      const stale = await me(one.tokens.access_token);
      const again = await me(two.tokens.access_token);
      expect(again).toBe(emailB);
      // F5 (ID-D01) fixed: claims apply in issue order (users.claims_issued_at), so the older token cannot put A back.
      expect(stale, `iat of the older token ${String(claimsOf(one.tokens.access_token)['iat'])}, of the newer ${String(claimsOf(two.tokens.access_token)['iat'])}`).toBe(emailB);
    } finally {
      await one?.context.close();
      await two?.context.close();
      await kcAdmin.deleteUser(emailA);
      await kcAdmin.deleteUser(emailB);
    }
  });

  // ------------------------------------------------------------------------
  // 6. Audit ID-D02: a code mailed to A, confirmed after the address became B
  // ------------------------------------------------------------------------
  test('6. verification code mailed to A, address changed to B before it is used (ID-D02): the code must not verify B', async ({ browser, request, kcAdmin }) => {
    const emailA = uniqueEmail('rs-otp-a');
    const emailB = uniqueEmail('rs-otp-b');
    let one: Awaited<ReturnType<typeof signIn>> | undefined;
    let two: Awaited<ReturnType<typeof signIn>> | undefined;
    try {
      await kcAdmin.createUser(emailA, PASSWORD, emailA, false);
      await kcAdmin.clearRequiredActions(emailA);
      const admin = await kcAdminApi(request);
      const userId = await admin.userId(emailA);
      one = await signIn(browser, emailA, PASSWORD);
      expect((await request.get(`${API_URL}/api/trips`, { headers: auth(one.tokens.access_token) })).status()).toBe(403);
      const asked = Date.now();
      const sent = await request.post(`${API_URL}/api/auth/email-verify/request`, { headers: auth(one.tokens.access_token) });
      expect(sent.status(), await sent.text()).toBeLessThan(300);
      const code = await mailedCode(request, emailA, /c[oó]digo|code/i, asked - 200);

      // The address becomes B (still unverified); a new token carries it. The mailbox of B never saw a code.
      expect((await admin.call('PUT', `/users/${userId}`, { email: emailB, emailVerified: false })).status()).toBe(204);
      two = await signIn(browser, emailB, PASSWORD);
      expect((await request.get(`${API_URL}/api/trips`, { headers: auth(two.tokens.access_token) })).status()).toBe(403);
      const confirm = await request.post(`${API_URL}/api/auth/email-verify/confirm`, { headers: auth(two.tokens.access_token), data: { code } });
      const trips = await request.get(`${API_URL}/api/trips`, { headers: auth(two.tokens.access_token) });
      // Open at 914441c (the code verified whoever held it), closed by PR #48: refused, and the new address stays unverified.
      expect(confirm.status(), await confirm.text()).toBe(400);
      expect(trips.status()).toBe(403);
    } finally {
      await one?.context.close();
      await two?.context.close();
      await kcAdmin.deleteUser(emailA);
      await kcAdmin.deleteUser(emailB);
    }
  });
});
