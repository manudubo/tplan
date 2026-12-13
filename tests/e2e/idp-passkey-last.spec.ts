import { expect, test } from './fixtures/kc-admin';
import type { CDPSession, Page } from '@playwright/test';
import crypto from 'node:crypto';

/**
 * PASSKEY-LAST-01 against a REAL Keycloak 26.6.1 (docs/design/PASSKEY-CHOOSER.md): the login
 * page asks for the passkey this browser used last (allowCredentials with that one id), so the
 * platform goes straight to it instead of listing every provider's passkeys. Chromium's CDP
 * virtual authenticator plays the device; a wrapper around navigator.credentials.get records
 * what the page asked for (and, in one test, strips the user handle from the answer).
 *
 * Runs in keycloak-flow.yml (CI_KEYCLOAK=1 makes every precondition required) and locally
 * against scripts/ci/keycloak-flow.sh, Chromium only. Pure helpers: idp-passkey-first-unit.spec.ts.
 */

const KEYCLOAK_URL = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const REALM = process.env.KEYCLOAK_REALM ?? 'japan-trip';
const REDIRECT_URI = 'http://localhost:5173/tplan/dashboard.html';
const REQUIRE_KC = process.env.CI_KEYCLOAK === '1';
const HAS_ADMIN = !!process.env.KC_ADMIN_CLIENT_ID && !!process.env.KC_ADMIN_CLIENT_SECRET;
const PASSWORD = 'Passkey-Last-Test-1!';
const LAST_KEY = `jp.passkey.last.${REALM}`;
const REGISTER = '&kc_action=webauthn-register-passwordless';

function pkce(): string {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}
const loginUrl = (extra = '') =>
  `${KEYCLOAK_URL}/realms/${REALM}/protocol/openid-connect/auth?client_id=japan-trip-frontend` +
  `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
  `&response_type=code&scope=openid&ui_locales=en&code_challenge=${pkce()}&code_challenge_method=S256${extra}`;
/** A page of the Keycloak origin that runs no theme script: where tests read the storage. */
const neutralUrl = `${KEYCLOAK_URL}/realms/${REALM}/.well-known/openid-configuration`;

const uniqueUser = (prefix: string) => `${prefix}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}@local`;

function trackAppRedirects(page: Page): URL[] {
  const hits: URL[] = [];
  page.on('request', (request) => {
    if (request.url().startsWith(REDIRECT_URI)) hits.push(new URL(request.url()));
  });
  return hits;
}
const issuedCode = (hits: URL[]) => hits.some((u) => u.searchParams.has('code'));

function trackPosts(page: Page): string[] {
  const bodies: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/login-actions/')) bodies.push(request.postData() ?? '');
  });
  return bodies;
}

async function addVirtualAuthenticator(page: Page): Promise<{ cdp: CDPSession; authenticatorId: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { cdp, authenticatorId };
}

/** Credential ids the virtual authenticator holds, as the browser reports them (base64url). */
async function heldIds(cdp: CDPSession, authenticatorId: string): Promise<string[]> {
  const { credentials } = await cdp.send('WebAuthn.getCredentials', { authenticatorId });
  return credentials.map((c) => Buffer.from(c.credentialId, 'base64').toString('base64url'));
}

/** No autofill UI in this "browser": the page's own prompt is the only request. */
async function withoutAutofill(page: Page): Promise<void> {
  await page.addInitScript(() => {
    PublicKeyCredential.isConditionalMediationAvailable = () => Promise.resolve(false);
  });
}

type Asked = { mediation: string | null; allow: string[] | null; rpId: string | null };

/**
 * Record every navigator.credentials.get() request in sessionStorage (it survives the page
 * navigations of one tab). `stripHandleOnce` hands the page the first answer that was asked
 * with allowCredentials without its user handle (what an authenticator may do when a single
 * credential is allowed).
 */
async function recordGets(page: Page, options: { stripHandleOnce?: boolean } = {}): Promise<void> {
  await page.addInitScript((opts) => {
    const b64u = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const original = navigator.credentials.get.bind(navigator.credentials);
    navigator.credentials.get = async (request?: CredentialRequestOptions) => {
      const pk = request?.publicKey;
      const log = JSON.parse(sessionStorage.getItem('__gets') ?? '[]');
      log.push({
        mediation: request?.mediation ?? null,
        allow: pk?.allowCredentials ? pk.allowCredentials.map((c) => b64u(c.id as ArrayBuffer)) : null,
        rpId: pk?.rpId ?? null,
      });
      sessionStorage.setItem('__gets', JSON.stringify(log));
      const answer = (await original(request)) as PublicKeyCredential | null;
      if (answer && opts.stripHandleOnce && pk?.allowCredentials?.length && !sessionStorage.getItem('__stripped')) {
        sessionStorage.setItem('__stripped', '1');
        const r = answer.response as AuthenticatorAssertionResponse;
        return { id: answer.id, rawId: answer.rawId, type: answer.type, response: { clientDataJSON: r.clientDataJSON, authenticatorData: r.authenticatorData, signature: r.signature, userHandle: null } } as never;
      }
      return answer;
    };
  }, options);
}
const asked = async (page: Page): Promise<Asked[]> => {
  // After a sign-in the tab is on the app's origin; the log lives in this tab's storage for Keycloak's.
  if (!page.url().startsWith(KEYCLOAK_URL)) await page.goto(neutralUrl);
  return JSON.parse(await page.evaluate(() => sessionStorage.getItem('__gets') ?? '[]'));
};
/** The requests of the page's own prompt (not the autofill one). */
const modal = async (page: Page) => (await asked(page)).filter((a) => a.mediation !== 'conditional');

const storedLast = async (page: Page): Promise<{ v: number; t: number; id: string; tr?: string[] } | null> => {
  await page.goto(neutralUrl);
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, LAST_KEY);
};

/** Register one more passkey on the page's authenticator for `username` (the first one signs in with the password). */
async function enrol(page: Page, username: string, withPassword: boolean): Promise<void> {
  await page.goto(loginUrl(REGISTER));
  if (withPassword) {
    await page.locator('#username').fill(username);
    await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/')),
      page.locator('#kc-login').click(),
    ]);
    await page.locator('#password').fill(PASSWORD);
    await page.locator('#kc-login').click();
  } // else: a returning browser, the page asks for the passkey by itself and signs in
  const hits = trackAppRedirects(page);
  const left = page.waitForEvent('framenavigated', {
    predicate: (frame) => frame === page.mainFrame() && !frame.url().startsWith(KEYCLOAK_URL),
    timeout: 20_000,
  });
  await page.locator('#registerWebAuthn').click();
  // Say where the page is stuck instead of timing the whole test out blind.
  await left.catch(async (err) => {
    const text = await page.locator('body').innerText({ timeout: 2_000 }).catch(() => '(no body)');
    throw new Error(`registration did not leave Keycloak: ${page.url()}\n${text.slice(0, 600)}\n${String(err).split('\n')[0]}`);
  });
  await expect.poll(() => issuedCode(hits)).toBe(true);
  await page.goto('about:blank');
  await page.context().clearCookies(); // a new visit, not an SSO session; the storage and the authenticator stay
}

test.describe('The passkey used last (live Keycloak, Chromium virtual authenticator)', () => {
  test.use({ storageState: { cookies: [], origins: [] } });

  test.beforeEach(async ({ request, browserName }) => {
    test.fixme(browserName !== 'chromium', 'CDP virtual authenticator is Chromium-only');
    const realm = await request.get(`${KEYCLOAK_URL}/realms/${REALM}`, { timeout: 5000 }).catch(() => null);
    test.fixme(!realm?.ok() && !REQUIRE_KC, 'needs Keycloak with the japan-trip realm (scripts/ci/keycloak-flow.sh)');
    test.fixme(!HAS_ADMIN && !REQUIRE_KC, 'needs KC_ADMIN_CLIENT_ID/SECRET');
    expect(realm?.ok(), `realm ${REALM} at ${KEYCLOAK_URL}`).toBe(true);
    expect(HAS_ADMIN, 'KC_ADMIN_CLIENT_ID/SECRET').toBe(true);
  });

  /**
   * A user with a passkey on the device. (Two passkeys of one user and site cannot be held by
   * one virtual authenticator - a second registration replaces the first, Chromium allows a
   * single internal authenticator and refuses to import a duplicate - so "a passkey from
   * another provider that is no longer here" is played by an id written into the page's
   * storage.) `held` is the id the device holds now.
   */
  async function userWithPasskey(page: Page, kcAdmin: { createUser: (u: string, p: string | null) => Promise<void>; clearRequiredActions: (u: string) => Promise<void> }, prefix: string) {
    const username = uniqueUser(prefix);
    await kcAdmin.createUser(username, PASSWORD);
    await kcAdmin.clearRequiredActions(username);
    const { cdp, authenticatorId } = await addVirtualAuthenticator(page);
    await enrol(page, username, true);
    await withoutAutofill(page);
    const [held] = await heldIds(cdp, authenticatorId);
    return { username, cdp, authenticatorId, held: held! };
  }
  const OTHER_PROVIDER_ID = Buffer.from('a passkey held by another provider, since removed').toString('base64url');
  const writeLast = async (page: Page, id: string) => {
    await page.goto(neutralUrl);
    await page.evaluate(([key, value]) => localStorage.setItem(key as string, JSON.stringify({ v: 1, t: Date.now(), id: value })), [LAST_KEY, id]);
  };

  test('enrolling remembers the new passkey; the next sign-in asks for exactly that one and Keycloak accepts the answer', async ({ page, kcAdmin }) => {
    const { username, held: first, cdp, authenticatorId } = await userWithPasskey(page, kcAdmin, 'pkl-last');
    try {
      expect((await storedLast(page))?.id, 'enrolment remembers the passkey').toBe(first);
      await enrol(page, username, false); // a second registration on this device replaces the first
      const [second] = await heldIds(cdp, authenticatorId);
      expect(second).not.toBe(first);
      const entry = await storedLast(page);
      expect(entry?.id, 'the last one wins').toBe(second);
      expect(Object.keys(entry!).sort()).toEqual(expect.arrayContaining(['id', 't', 'v']));
      expect(JSON.stringify(entry)).not.toContain(username);

      await recordGets(page);
      const hits = trackAppRedirects(page);
      const posts = trackPosts(page);
      await page.goto(loginUrl());
      await expect.poll(() => issuedCode(hits)).toBe(true);

      const requests = await modal(page);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.allow, 'exactly the remembered credential').toEqual([second]);
      expect(requests[0]!.rpId).toBeTruthy();
      expect(posts.every((body) => !body.includes('username='))).toBe(true);
      expect(posts.some((body) => body.includes('userHandle='))).toBe(true);
      expect((await storedLast(page))?.id).toBe(second);
    } finally {
      await kcAdmin.deleteUser(username);
    }
  });

  test('the remembered passkey is not on the device: the prompt fails once, the next one is the plain list and signs in', async ({ page, kcAdmin }) => {
    const { username, held } = await userWithPasskey(page, kcAdmin, 'pkl-gone');
    try {
      await writeLast(page, OTHER_PROVIDER_ID);
      await recordGets(page);
      const hits = trackAppRedirects(page);
      await page.goto(loginUrl());
      // The automatic prompt asked for the missing credential and failed: no sign-in, the panel
      // says so and offers the retry. Never a loop: one request so far.
      await expect(page.locator('#jp-passkey-status')).toContainText('not available', { timeout: 15_000 });
      expect(issuedCode(hits)).toBe(false);
      expect(page.url()).toContain(KEYCLOAK_URL);
      expect(await modal(page)).toEqual([expect.objectContaining({ allow: [OTHER_PROVIDER_ID] })]);

      await page.locator('#jp-passkey-continue').click();
      await expect.poll(() => issuedCode(hits)).toBe(true);
      const requests = await modal(page);
      expect(requests).toHaveLength(2);
      expect(requests[1]!.allow, 'the retry is discoverable').toBeNull();
      expect((await storedLast(page))?.id, 'signing in makes the passkey that worked the last one').toBe(held);
    } finally {
      await kcAdmin.deleteUser(username);
    }
  });

  test('a cancelled prompt leaves the user on the page, and the passkey stays remembered', async ({ page, kcAdmin }) => {
    const { username, held } = await userWithPasskey(page, kcAdmin, 'pkl-cancel');
    try {
      await page.addInitScript(() => {
        const original = navigator.credentials.get.bind(navigator.credentials);
        navigator.credentials.get = (request?: CredentialRequestOptions) =>
          request?.mediation === 'conditional' ? original(request) : Promise.reject(new DOMException('cancelled', 'NotAllowedError'));
      });
      await recordGets(page);
      const hits = trackAppRedirects(page);
      await page.goto(loginUrl());
      await expect(page.locator('#jp-passkey-status')).toContainText('not available');
      await expect(page.locator('#username')).toBeVisible(); // the e-mail form is there
      expect(issuedCode(hits)).toBe(false);
      expect(page.url()).toContain(KEYCLOAK_URL);
      expect(await modal(page)).toHaveLength(1); // no loop
      expect((await storedLast(page))?.id).toBe(held);
    } finally {
      await kcAdmin.deleteUser(username);
    }
  });

  test('an answer without a user handle is not posted: the page forgets that id and asks once more for any passkey', async ({ page, kcAdmin }) => {
    const { username, held } = await userWithPasskey(page, kcAdmin, 'pkl-nohandle');
    try {
      await recordGets(page, { stripHandleOnce: true });
      const hits = trackAppRedirects(page);
      await page.goto(loginUrl());
      await expect.poll(() => issuedCode(hits)).toBe(true);
      const requests = await modal(page);
      expect(requests).toHaveLength(2);
      expect(requests[0]!.allow).toEqual([held]);
      expect(requests[1]!.allow).toBeNull();
    } finally {
      await kcAdmin.deleteUser(username);
    }
  });

  test('"Use another account" drops the remembered passkey when the other account signs in, not before', async ({ page, kcAdmin }) => {
    const { username } = await userWithPasskey(page, kcAdmin, 'pkl-other');
    const other = uniqueUser('pkl-other-pw');
    await kcAdmin.createUser(other, PASSWORD);
    await kcAdmin.clearRequiredActions(other);
    try {
      // The automatic prompt hangs (a sheet nobody answers) until the page aborts it.
      await page.addInitScript(() => {
        const original = navigator.credentials.get.bind(navigator.credentials);
        navigator.credentials.get = (request?: CredentialRequestOptions) =>
          request?.mediation === 'conditional'
            ? original(request)
            : new Promise((_resolve, reject) => request?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
      });
      await page.goto(loginUrl());
      await page.locator('#jp-passkey-other').click();
      await page.locator('#username').fill(other);
      expect(await page.evaluate((key) => localStorage.getItem(key) !== null, LAST_KEY), 'still there before the other account signs in').toBe(true);
      await Promise.all([
        page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/')),
        page.locator('#kc-login').click(),
      ]);
      expect(await storedLast(page)).toBeNull();
    } finally {
      await kcAdmin.deleteUser(username);
      await kcAdmin.deleteUser(other);
    }
  });
});
