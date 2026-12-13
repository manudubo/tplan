// Regenerates the HTML snapshots idp-theme-render.spec.ts renders (real Keycloak output).
//
//   KEYCLOAK_URL=http://localhost:8080 KC_ADMIN_PASSWORD=... node tests/e2e/fixtures/idp-theme/capture.mjs
//
// Production serves Keycloak under /auth, so capture from a Keycloak started with
// KC_HTTP_RELATIVE_PATH=/auth (KEYCLOAK_URL=http://localhost:8080/auth) to get the same URLs.
//
// Needs a Keycloak with the japan-trip realm (scripts/ci/keycloak-flow.sh) whose login theme is
// this checkout's keycloak/themes/japan-trip, registration open, and the master admin password
// (read from KC_ADMIN_PASSWORD or the file in KC_MASTER_ADMIN_PASSWORD_FILE). It creates
// throwaway users and deletes them again. Snapshots are scrubbed: scripts removed, session
// codes, tab ids and the throwaway e-mail replaced, resource URLs rewritten to /resources/.
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const KC = process.env.KEYCLOAK_URL ?? 'http://localhost:8080';
const REALM = process.env.KEYCLOAK_REALM ?? 'japan-trip';
const OUT = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_PW =
  process.env.KC_ADMIN_PASSWORD ?? fs.readFileSync(process.env.KC_MASTER_ADMIN_PASSWORD_FILE ?? '', 'utf8').trim();
const PW = `Aa1!${crypto.randomBytes(12).toString('base64url')}`;
const AUTH =
  `${KC}/realms/${REALM}/protocol/openid-connect/auth?client_id=japan-trip-frontend` +
  '&redirect_uri=http%3A%2F%2Flocalhost%3A5173%2Ftplan%2Fdashboard.html&response_type=code&scope=openid' +
  '&ui_locales=en&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256';

const tok = await (
  await fetch(`${KC}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: 'admin-cli', grant_type: 'password', username: 'admin', password: ADMIN_PW }),
  })
).json();
const admin = (method, p, body) =>
  fetch(`${KC}/admin/realms/${REALM}${p}`, {
    method,
    headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
const created = [];
async function mkUser(label, requiredActions = []) {
  const email = `theme-${label}-${crypto.randomBytes(3).toString('hex')}@example.test`;
  await admin('POST', '/users', {
    username: email, email, enabled: true, emailVerified: true, firstName: 'Test', lastName: 'User', requiredActions,
    credentials: [{ type: 'password', value: PW, temporary: false }],
  });
  created.push(email);
  // Keycloak adds the realm's default required actions (create a passkey) to a new user, and
  // that step would come before the one a snapshot is about to show: set exactly the wanted ones.
  const [user] = await (await admin('GET', `/users?username=${encodeURIComponent(email)}&exact=true`)).json();
  await admin('PUT', `/users/${user.id}`, { requiredActions });
  return email;
}

const browser = await chromium.launch();
const snaps = [];
async function snap(page, name, served) {
  await page.waitForLoadState('domcontentloaded');
  let html = served ?? (await page.content());
  html = html
    .replace(/<script[\s\S]*?<\/script>/g, '')
    .replace(/(session_code|tab_id|execution|client_data|kc_locale)=[^&"'\s]+/g, '$1=x')
    .replace(/\/resources\/[^/]+\/(login|common)\//g, '/resources/$1/')
    .replace(/theme-[a-z-]+-[0-9a-f]{6}(@|%40)example\.test/g, 'traveler$1example.test')
    .replace(/\?v=[0-9a-f]{12}/g, '?v=snapshot') // the hash changes with every CSS edit; the static spec checks the real one
    .split(KC).join('')
    .replace(/\/auth\/resources\//g, '/resources/'); // production serves Keycloak under /auth
  fs.writeFileSync(path.join(OUT, `${name}.html`), html);
  snaps.push(name);
}
async function ctx() {
  const c = await browser.newContext({ locale: 'en-US' });
  return { c, p: await c.newPage() };
}
async function toPasswordStep(p, email) {
  await p.goto(AUTH);
  await p.fill('#username', email);
  await p.click('#kc-login');
  await p.waitForSelector('#password');
}

try {
  let { c, p } = await ctx();
  const served = await (await p.goto(AUTH)).text(); // the server's HTML: the theme script has not touched it
  await snap(p, 'username', served);
  await p.click('#kc-registration a');
  await snap(p, 'register');
  await c.close();

  const email = await mkUser('pw');
  ({ c, p } = await ctx());
  await toPasswordStep(p, email);
  await snap(p, 'password');
  await p.fill('#password', 'wrong-password');
  await p.click('#kc-login');
  await p.waitForSelector('#input-error-password');
  await snap(p, 'password-error');
  await c.close();

  const passkey = await mkUser('pk', ['webauthn-register-passwordless']);
  ({ c, p } = await ctx());
  await toPasswordStep(p, passkey);
  await p.fill('#password', PW);
  await p.click('#kc-login');
  await p.waitForSelector('#registerWebAuthn');
  await snap(p, 'webauthn-register');
  await c.close();

  // The same enrolment page failing in a flow that is NOT app-initiated (sign-up and first
  // sign-in): the person cancels the browser prompt. footer.ftl keeps the e-mail recovery link here.
  ({ c, p } = await ctx());
  await toPasswordStep(p, passkey);
  await p.fill('#password', PW);
  await p.click('#kc-login');
  await p.waitForSelector('#registerWebAuthn');
  await p.evaluate(() => {
    document.getElementById('error').value = 'NotAllowedError: The operation either timed out or was not allowed.';
    document.getElementById('register').requestSubmit();
  });
  await p.waitForSelector('#kc-try-again');
  await snap(p, 'webauthn-error-enrol');
  await c.close();

  // App-initiated registration ("add a passkey" from the profile page, kc_action=...): the
  // person is signed in, so no e-mail recovery link. A virtual authenticator stands in for the phone.
  const newAuthenticator = (cdp) =>
    cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
    });
  const aia = await mkUser('aia');
  ({ c, p } = await ctx());
  await p.clock.setFixedTime(new Date(2026, 9, 9, 14, 41)); // one minute, so both labels below start the same
  const cdp = await c.newCDPSession(p);
  await cdp.send('WebAuthn.enable', { enableUI: false });
  const first = await newAuthenticator(cdp);
  await p.goto(`${AUTH}&kc_action=webauthn-register-passwordless`);
  await p.fill('#username', aia);
  await p.click('#kc-login');
  await p.fill('#password', PW);
  await p.click('#kc-login');
  await p.waitForSelector('#registerWebAuthn');
  await snap(p, 'webauthn-register-aia');
  await Promise.all([p.waitForEvent('framenavigated', (f) => f === p.mainFrame() && !f.url().startsWith(KC)), p.click('#registerWebAuthn')]);

  // A second phone, but the page lost its memory of the first label (storage cleared): the
  // server sees the same label twice -> "Device already exists with the same name".
  await cdp.send('WebAuthn.removeVirtualAuthenticator', first);
  await newAuthenticator(cdp);
  await p.goto(`${AUTH}&kc_action=webauthn-register-passwordless`);
  await p.waitForSelector('#registerWebAuthn');
  await p.evaluate(() => localStorage.clear());
  await p.click('#registerWebAuthn');
  await p.waitForSelector('#kc-try-again');
  await snap(p, 'webauthn-error-aia');

  await c.close();

  // Passkey sign-in step of a passkey-only account (fresh browser, authenticator C holds its passkey).
  const only = await mkUser('only');
  ({ c, p } = await ctx());
  const cdp2 = await c.newCDPSession(p);
  await cdp2.send('WebAuthn.enable', { enableUI: false });
  await newAuthenticator(cdp2);
  await p.goto(`${AUTH}&kc_action=webauthn-register-passwordless`);
  await p.fill('#username', only);
  await p.click('#kc-login');
  await p.fill('#password', PW);
  await p.click('#kc-login');
  await p.waitForSelector('#registerWebAuthn');
  await Promise.all([p.waitForEvent('framenavigated', (f) => f === p.mainFrame() && !f.url().startsWith(KC)), p.click('#registerWebAuthn')]);
  const [onlyUser] = await (await admin('GET', `/users?username=${encodeURIComponent(only)}&exact=true`)).json();
  for (const cred of await (await admin('GET', `/users/${onlyUser.id}/credentials`)).json()) {
    if (cred.type === 'password') await admin('DELETE', `/users/${onlyUser.id}/credentials/${cred.id}`);
  }
  await c.close();
  ({ c, p } = await ctx()); // a browser that has never seen the passkey: Keycloak still shows its sign-in step
  await p.goto(AUTH);
  await p.fill('#username', only);
  await p.click('#kc-login');
  await p.waitForSelector('#authenticateWebAuthnButton');
  await snap(p, 'webauthn-authenticate');
  await p.evaluate(() => {
    document.getElementById('error').value = 'NotAllowedError: The operation either timed out or was not allowed.';
    document.getElementById('webauth').requestSubmit();
  });
  await p.waitForSelector('#kc-try-again');
  await snap(p, 'webauthn-error-login');
  await c.close();

  const upd = await mkUser('upd', ['UPDATE_PASSWORD']);
  ({ c, p } = await ctx());
  await toPasswordStep(p, upd);
  await p.fill('#password', PW);
  await p.click('#kc-login');
  await p.waitForSelector('#password-new');
  await p.fill('#password-new', 'a');
  await p.fill('#password-confirm', 'b');
  await p.click('#kc-passwd-update-form [type=submit]');
  await snap(p, 'update-password-error');
  await c.close();

  ({ c, p } = await ctx());
  await p.goto(AUTH.replace('redirect_uri=http', 'redirect_uri=https%3A%2F%2Fevil.example%2F&x=http'));
  await snap(p, 'error');
  await p.goto(AUTH.replace('japan-trip-frontend', 'no-such-client'));
  await snap(p, 'error-client');
  await c.close();

  // The sign-in session cookie is gone (expired or cleared): "This link has expired".
  ({ c, p } = await ctx());
  await p.goto(AUTH);
  await c.clearCookies();
  await p.fill('#username', 'traveler@example.test');
  await p.click('#kc-login');
  await p.waitForSelector('#kc-error-message');
  await snap(p, 'error-expired');
  await c.close();

  // Pages Keycloak serves WITHOUT a client (no client.baseUrl): the theme links back through
  // theme.properties jpAppUrl. login-actions/restart is what the app's "Sign up" ended on in
  // production (GET /registrations -> 400 -> restart):
  //   no sign-in session   -> RESTART_AUTHENTICATION_ERROR cookie_not_found   -> "This link has expired"
  //   a live SSO session   -> RESTART_AUTHENTICATION_ERROR already_logged_in -> "You are already logged in."
  const RESTART = `${KC}/realms/${REALM}/login-actions/restart?skip_logout=false`;
  ({ c, p } = await ctx());
  await p.goto(RESTART);
  await p.waitForSelector('#kc-error-message');
  await snap(p, 'error-expired-no-client');
  await c.close();

  const live = await mkUser('live');
  ({ c, p } = await ctx());
  await c.route('http://localhost:5173/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<p>app</p>' }));
  await toPasswordStep(p, live);
  await p.fill('#password', PW);
  await Promise.all([p.waitForRequest(/localhost:5173/), p.click('#kc-login')]);
  await p.waitForLoadState('load');
  await p.goto(RESTART);
  await p.waitForSelector('#jp-already-continue');
  await snap(p, 'info-already-logged-in');
  await c.close();

  // "You are logged out": the generic info page.
  ({ c, p } = await ctx());
  await p.goto(`${KC}/realms/${REALM}/protocol/openid-connect/logout`);
  await p.click('#kc-logout');
  await p.waitForSelector('#kc-info-message', { state: 'attached' });
  await snap(p, 'info');
  await c.close();

} finally {
  for (const email of created) {
    const users = await (await admin('GET', `/users?username=${encodeURIComponent(email)}&exact=true`)).json();
    for (const u of users) await admin('DELETE', `/users/${u.id}`);
  }
  await browser.close();
}
console.log('captured', snaps.join(', '));
