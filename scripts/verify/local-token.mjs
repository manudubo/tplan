#!/usr/bin/env node
/**
 * An access token of the LOCAL test user, for Schemathesis and the tampered-token probe (docs/verification/README.md).
 * Status: escrito, sin correr (written where no browser exists).
 *
 *   set -a; . <run-env of the real stack>; set +a
 *   node scripts/verify/local-token.mjs --out <file>
 *
 * The realm allows no password grant on any client (direct_access_grants_enabled = false), so this signs in the way
 * the real-stack specs do (tests/e2e/fixtures/realStack.ts signIn): Keycloak's browser flow in headless Chromium,
 * username then password, PKCE S256, redirect to the inert silent-check-sso.html, code exchanged at the token
 * endpoint. Playwright comes from tests/node_modules (npm ci in tests/ and `npx playwright install chromium` first).
 *
 * Reads KEYCLOAK_URL, KEYCLOAK_REALM, E2E_TEST_USERNAME, E2E_TEST_PASSWORD and E2E_APP_ORIGIN from the environment.
 * Refuses a Keycloak or app origin that is not local. Writes the token to --out with mode 600 and prints only its
 * lifetime; the token and the password are never printed.
 */
import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync, chmodSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertLocalUrl } from './local-target.mjs';

const repo = join(dirname(fileURLToPath(import.meta.url)), '../..');
const outIdx = process.argv.indexOf('--out');
const out = outIdx > 0 ? process.argv[outIdx + 1] : '';
const kc = (process.env.KEYCLOAK_URL ?? '').replace(/\/+$/, '');
const realm = process.env.KEYCLOAK_REALM || 'japan-trip';
const appOrigin = (process.env.E2E_APP_ORIGIN || 'http://localhost:5173').replace(/\/+$/, '');
const user = process.env.E2E_TEST_USERNAME ?? '';
const password = process.env.E2E_TEST_PASSWORD ?? '';

function fail(msg) {
  console.error(`local-token: ${msg}`);
  process.exit(2);
}

if (!out) fail('usage: local-token.mjs --out <file>');
if (!kc || !user || !password) fail('KEYCLOAK_URL, E2E_TEST_USERNAME and E2E_TEST_PASSWORD must be set (source the run env of the real stack)');
try {
  assertLocalUrl(kc, 'KEYCLOAK_URL');
  assertLocalUrl(appOrigin, 'E2E_APP_ORIGIN');
} catch (err) {
  fail(err.message);
}

const { chromium } = createRequire(join(repo, 'tests', 'package.json'))('@playwright/test');
const oidc = `${kc}/realms/${encodeURIComponent(realm)}/protocol/openid-connect`;
const redirectUri = `${appOrigin}/tplan/silent-check-sso.html`;
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const authorize = `${oidc}/auth?${new URLSearchParams({
  client_id: 'japan-trip-frontend',
  redirect_uri: redirectUri,
  response_type: 'code',
  response_mode: 'query',
  scope: 'openid',
  ui_locales: 'en',
  state: randomBytes(8).toString('hex'),
  nonce: randomBytes(8).toString('hex'),
  code_challenge: challenge,
  code_challenge_method: 'S256',
})}`;

const browser = await chromium.launch();
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  // The code is read from the query string of the request to the redirect page (Playwright reports no fragments).
  const landedP = new Promise((resolve) => {
    page.on('request', (r) => {
      if (r.url().startsWith(redirectUri) && r.url().includes('code=')) resolve(r.url());
    });
  });
  await page.goto(authorize);
  await page.locator('input[name="username"]').fill(user);
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/login-actions/')),
    page.locator('input[name="username"]').press('Enter'),
  ]);
  await page.locator('input[name="password"]').waitFor({ state: 'visible' });
  await page.locator('input[name="password"]').fill(password);
  await page.locator('input[name="password"]').press('Enter');
  let timer;
  const landed = await Promise.race([landedP, new Promise((resolve) => (timer = setTimeout(() => resolve(''), 30_000)))]);
  clearTimeout(timer);
  if (!landed) fail('Keycloak did not redirect back with a code (wrong password, required action or theme change?)');
  const res = await context.request.post(`${oidc}/token`, {
    form: {
      grant_type: 'authorization_code',
      client_id: 'japan-trip-frontend',
      code: new URL(landed).searchParams.get('code') ?? '',
      redirect_uri: redirectUri,
      code_verifier: verifier,
    },
  });
  if (res.status() !== 200) fail(`token endpoint answered ${res.status()}`);
  const { access_token: token, expires_in: expiresIn } = await res.json();
  writeFileSync(out, `${token}\n`, { mode: 0o600 });
  chmodSync(out, 0o600);
  console.log(`access token of ${user} written to ${out} (expires in ${expiresIn} s)`);
} finally {
  await browser.close();
}
