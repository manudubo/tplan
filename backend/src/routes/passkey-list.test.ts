import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, resetDb } from '../test-utils/db';
import { installFakeKeycloak, kcId, type FakeKeycloak } from '../test-utils/fake-keycloak';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { passkeysFromBackend } from './users';
import { webauthnIdOf } from '../auth/keycloak-admin';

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

// Roadmap 02 (docs/design/roadmap/02-passkeys-signal-api.md): the ids for PublicKeyCredential.signalAllAcceptedCredentials.
describe('GET /api/users/me/passkeys/ids (roadmap 02)', () => {
  // 16 bytes 0x00..0x0f, as Keycloak may store it (standard base64 with padding) and as the Signal API takes it.
  const BYTES = Buffer.from(Array.from({ length: 16 }, (_, i) => i));
  const STD = BYTES.toString('base64');
  const URL_ID = BYTES.toString('base64url');
  const data = (credentialId: string) => JSON.stringify({ credentialId, counter: 0 });
  const ids = (sub: string, env: object = on(), headers: Record<string, string> = ME) =>
    call('GET', '/api/users/me/passkeys/ids', { sub, headers, env: env as never });

  it('off by default: 404 and Keycloak is not asked', async () => {
    const sub = signedIn();
    kc.addCredential(sub, PASSKEY, { credentialData: data(STD) });
    const res = await ids(sub, kc.env);
    expect(res.status).toBe(404);
    expect(kc.count('credentials')).toBe(0);
  });

  it('on: the user handle (base64url of the UTF-8 sub) and every WebAuthn id, re-encoded as base64url', async () => {
    const sub = signedIn();
    const second = Buffer.from(Array.from({ length: 20 }, (_, i) => 255 - i));
    kc.addCredential(sub, PASSKEY, { credentialData: data(STD) });
    kc.addCredential(sub, 'webauthn', { credentialData: data(second.toString('base64url')) });
    kc.addCredential(sub, 'password', { credentialData: '{"hashIterations":5}' });
    const res = await ids(sub);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body).toEqual({
      success: true,
      data: { userId: Buffer.from(sub, 'utf8').toString('base64url'), credentialIds: [URL_ID, second.toString('base64url')], complete: true },
    });
  });

  it('complete is false when one WebAuthn credential has no readable id (the page then sends nothing)', async () => {
    const sub = signedIn();
    kc.addCredential(sub, PASSKEY, { credentialData: data(STD) });
    kc.addCredential(sub, PASSKEY, { credentialData: '{"publicKey":"x"}' });
    const res = await ids(sub);
    expect(res.body).toMatchObject({ data: { credentialIds: [URL_ID], complete: false } });
  });

  it('open to an unverified address, like the list (no email_not_verified side effect on the page)', async () => {
    const sub = signedIn();
    const res = await ids(sub, { ...on(), REQUIRE_VERIFIED_EMAIL: 'true' }, { ...ME, 'x-test-email-verified': 'false' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ data: { credentialIds: [], complete: true } });
  });

  it('503 when Keycloak cannot answer', async () => {
    const sub = signedIn();
    kc.fail('credentials', '500');
    const res = await ids(sub);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'try_again_later' });
  });
});

describe('webauthnIdOf: the id the Signal API gets is exact or absent', () => {
  const bytes = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37) % 256));
  it.each([
    ['standard base64 with padding', bytes.toString('base64')],
    ['standard base64 without padding', bytes.toString('base64').replace(/=+$/, '')],
    ['base64url', bytes.toString('base64url')],
  ])('reads %s', (_label, id) => {
    expect(webauthnIdOf(JSON.stringify({ credentialId: id }))).toBe(bytes.toString('base64url'));
  });
  it.each([
    ['no data', undefined],
    ['not JSON', 'credentialId=abc'],
    ['no credentialId', '{"counter":1}'],
    ['a number', '{"credentialId":12}'],
    ['too short (8 bytes)', JSON.stringify({ credentialId: Buffer.alloc(8, 1).toString('base64') })],
    ['too long (1024 bytes)', JSON.stringify({ credentialId: Buffer.alloc(1024, 1).toString('base64') })],
    ['two alphabets', JSON.stringify({ credentialId: 'ab+c-d/e_fghijklmnopqrstuvwx' })],
    ['not base64', JSON.stringify({ credentialId: 'not base64 at all!!' })],
  ])('null for %s', (_label, value) => {
    expect(webauthnIdOf(value)).toBeNull();
  });
});
