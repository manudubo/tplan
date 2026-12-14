import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, resetDb } from '../test-utils/db';
import { installFakeKeycloak, kcId, type FakeKeycloak } from '../test-utils/fake-keycloak';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { passkeysFromBackend } from './users';

// IDP-03 v2 (docs/security/api-audience-and-scopes.md): with the v2 account roles the SPA token keeps view-profile only,
// so the profile page lists the account's passkeys through GET /api/users/me/passkeys, which reads them with the service
// account. Behind PASSKEYS_FROM_BACKEND (off: 404, and the page reads the Account REST API as before).

const PASSKEY = 'webauthn-passwordless';
let kc: FakeKeycloak;
const ME = { 'x-test-email': 'ana@example.com', 'x-test-name': 'Ana' };
const on = () => ({ ...kc.env, PASSKEYS_FROM_BACKEND: 'true' });

beforeEach(async () => {
  await resetDb();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  kc = installFakeKeycloak();
  __resetRateLimitsForTests();
  __setRateLimitingEnabledForTests(false);
});
afterEach(() => {
  __setRateLimitingEnabledForTests(false);
  kc.uninstall();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

function signedIn(): string {
  const sub = kcId();
  kc.add(sub);
  return sub;
}

const list = (sub: string, env: object = on(), headers: Record<string, string> = ME) =>
  call('GET', '/api/users/me/passkeys', { sub, headers, env: env as never });

describe('GET /api/users/me/passkeys (IDP-03 v2)', () => {
  it('off by default: the same 404 as an unknown route, and Keycloak is not asked', async () => {
    const sub = signedIn();
    kc.addCredential(sub, PASSKEY);
    const res = await list(sub, kc.env);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'not_found' });
    expect(kc.count('credentials')).toBe(0);
    expect(passkeysFromBackend({})).toBe(false);
    expect(passkeysFromBackend({ PASSKEYS_FROM_BACKEND: 'false' })).toBe(false);
    expect(passkeysFromBackend({ PASSKEYS_FROM_BACKEND: ' TRUE ' })).toBe(true);
    expect(passkeysFromBackend({ PASSKEYS_FROM_BACKEND: '1' })).toBe(true);
  });

  it("on: the caller's passkeys only, with id, type, label and registration time and nothing else", async () => {
    const sub = signedIn();
    const a = kc.addCredential(sub, PASSKEY, { userLabel: 'Phone', createdDate: 1_760_000_000_000, credentialData: '{"publicKey":"x"}', secretData: 's', priority: 10 });
    kc.addCredential(sub, 'password', { userLabel: 'My password' });
    const b = kc.addCredential(sub, PASSKEY, { userLabel: null, createdDate: 'yesterday' });
    const other = kcId();
    kc.add(other);
    kc.addCredential(other, PASSKEY, { userLabel: 'Not mine' });

    const res = await list(sub);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body).toEqual({
      success: true,
      data: [
        { id: a, type: PASSKEY, userLabel: 'Phone', createdDate: 1_760_000_000_000 },
        { id: b, type: PASSKEY, userLabel: null, createdDate: null },
      ],
    });
  });

  it('open to an account whose address is not verified yet (the profile page shows the list to it)', async () => {
    const sub = signedIn();
    kc.addCredential(sub, PASSKEY);
    const res = await list(sub, { ...on(), REQUIRE_VERIFIED_EMAIL: 'true' }, { ...ME, 'x-test-email-verified': 'false' });
    expect(res.status).toBe(200);
    expect((res.body['data'] as unknown[]).length).toBe(1);
  });

  it('503 try_again_later when Keycloak cannot answer or the service account is not configured', async () => {
    const sub = signedIn();
    kc.fail('credentials', '500');
    expect((await list(sub)).body).toMatchObject({ code: 'try_again_later' });
    kc.heal();
    const res = await list(sub, { ...on(), KEYCLOAK_RECOVERY_CLIENT_SECRET: '' });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'try_again_later' });
  });

  it('needs a signed-in caller', async () => {
    const res = await call('GET', '/api/users/me/passkeys', { env: on() as never });
    expect(res.status).toBe(401);
  });
});
