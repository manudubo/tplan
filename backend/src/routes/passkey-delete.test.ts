import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

// The notice goes out through deliverEmail: record what it is given instead of opening a connection.
const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; text: string; html: string }>, fail: false }));
vi.mock('../auth/otp-email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/otp-email')>()),
  deliverEmail: async (_cfg: unknown, to: string, subject: string, text: string, html: string) => {
    if (mail.fail) throw new Error('smtp down for ana@example.com');
    mail.sent.push({ to, subject, text, html });
  },
}));

import { closeDbPools } from '../db';
import { call, snapshotDb } from '../test-utils/app';
import { closeTestPool, resetDb, testPool } from '../test-utils/db';
import { installFakeKeycloak, kcId, type FakeKeycloak } from '../test-utils/fake-keycloak';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { acquireCredentialLease } from '../db/queries/credential-lease';
import { systemDb } from '../db/rls';
import { __settleSecurityNoticesForTests } from '../auth/security-notice';

// ID-D05: DELETE /api/users/me/passkeys/:credentialId against a real Postgres and a fake Keycloak.

const PASSKEY = 'webauthn-passwordless';
let kc: FakeKeycloak;
let logs: string[];
const fresh = (age = 10): Record<string, string> => ({ 'x-test-iat': '4102444800', 'x-test-auth-age': String(age) });
const ME = { 'x-test-email': 'ana@example.com', 'x-test-name': 'Ana' };

beforeEach(async () => {
  await resetDb();
  logs = [];
  mail.sent = [];
  mail.fail = false;
  const keep = (...a: unknown[]) => void logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  vi.spyOn(console, 'warn').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'info').mockImplementation(keep);
  kc = installFakeKeycloak();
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

async function signUp() {
  const sub = kcId();
  kc.add(sub);
  const res = await call('GET', '/api/users/me', { sub, env: kc.env, headers: ME });
  expect(res.status).toBe(201);
  return { sub, id: (res.body['data'] as { id: number }).id };
}

const del = (sub: string, credentialId: string, headers: Record<string, string> = fresh()) =>
  call('DELETE', `/api/users/me/passkeys/${credentialId}`, { sub, headers: { ...ME, ...headers }, env: kc.env });

const types = (sub: string) => (kc.credentials.get(sub) ?? []).map((c) => c.type);

describe('DELETE /api/users/me/passkeys/:id: the rule', () => {
  it('deletes a passkey when another one is left', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    const res = await del(u.sub, a);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { remaining: 1 } });
    expect(types(u.sub)).toEqual([PASSKEY]);
  });

  it('roadmap 02: the answer carries the WebAuthn id of the removed passkey (base64url) for signalUnknownCredential', async () => {
    const u = await signUp();
    const id = Buffer.from(Array.from({ length: 16 }, (_, i) => 200 + i));
    const a = kc.addCredential(u.sub, PASSKEY, { credentialData: JSON.stringify({ credentialId: id.toString('base64') }) });
    kc.addCredential(u.sub, PASSKEY);
    const res = await del(u.sub, a);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { remaining: 1, credentialId: id.toString('base64url') } });
  });

  it('409 last_passkey for the last passkey of a passkey-only account: nothing is deleted', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    const res = await del(u.sub, a);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, error: 'last_passkey', code: 'last_passkey' });
    expect(kc.count('credential_delete')).toBe(0);
    expect(types(u.sub)).toEqual([PASSKEY]);
  });

  it('an account with a password may delete its last passkey', async () => {
    const u = await signUp();
    kc.addCredential(u.sub, 'password');
    const a = kc.addCredential(u.sub, PASSKEY);
    const res = await del(u.sub, a);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { remaining: 0 } });
    expect(types(u.sub)).toEqual(['password']);
  });

  it('a credential that is not a passkey is not deleted (404), even with the right id', async () => {
    const u = await signUp();
    const pw = kc.addCredential(u.sub, 'password');
    kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    const res = await del(u.sub, pw);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'passkey_not_found' });
    expect(types(u.sub)).toContain('password');
  });

  it("another user's credential answers the same 404 and is not touched", async () => {
    const mine = await signUp();
    kc.addCredential(mine.sub, PASSKEY);
    kc.addCredential(mine.sub, PASSKEY);
    const other = kcId();
    kc.add(other);
    const theirs = kc.addCredential(other, PASSKEY);
    kc.addCredential(other, PASSKEY);
    const res = await del(mine.sub, theirs);
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'passkey_not_found' });
    expect(kc.credentials.get(other)).toHaveLength(2);
  });

  it.each(['not-a-uuid', '123', '..%2F..%2Fusers', 'x'.repeat(80)])('a malformed id (%s) is a 404 and Keycloak is not asked', async (bad) => {
    const u = await signUp();
    const res = await del(u.sub, bad);
    expect(res.status).toBe(404);
    expect(kc.count('credentials')).toBe(0);
  });
});

describe('DELETE /api/users/me/passkeys/:id: who may', () => {
  it('401 without a token', async () => {
    const res = await call('DELETE', `/api/users/me/passkeys/${'1'.repeat(8)}-1111-4111-8111-111111111111`, { env: kc.env });
    expect(res.status).toBe(401);
    expect(kc.calls).toEqual([]);
  });

  it.each([
    ['no auth_time', {}],
    ['an auth_time older than 300 s', { 'x-test-auth-age': '301' }],
    ['an auth_time that is not a number', { 'x-test-auth-time': 'abc' }],
    ['an auth_time an hour in the future', { 'x-test-auth-age': '-3600' }],
  ])('403 reauth_required with %s: nothing is touched', async (_l, extra) => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    const before = await snapshotDb();
    const calls = kc.calls.length;
    const res = await del(u.sub, a, { 'x-test-iat': '4102444800', ...extra });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ success: false, error: 'reauth_required', code: 'reauth_required' });
    expect(await snapshotDb()).toBe(before);
    expect(kc.calls.length).toBe(calls);
    expect(kc.credentials.get(u.sub)).toHaveLength(2);
  });

  it('a sign-in 299 s old is accepted', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    expect((await del(u.sub, a, fresh(299))).status).toBe(200);
  });
});

describe('DELETE /api/users/me/passkeys/:id: Keycloak trouble', () => {
  it.each([
    ['credentials', '500'],
    ['credentials', 'throw'],
    ['token', '503'],
  ] as const)('%s %s while reading: 503 and nothing is deleted', async (stage, mode) => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    kc.fail(stage, mode);
    const res = await del(u.sub, a);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, error: 'try_again_later', code: 'try_again_later' });
    expect(JSON.stringify(res.body)).not.toContain('do-not-leak');
    expect(kc.count('credential_delete')).toBe(0);
    kc.heal();
    expect(kc.credentials.get(u.sub)).toHaveLength(2);
  });

  it('a failing delete is a 503 and the passkey stays; a retry works', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    kc.fail('credential_delete', '500', 1);
    expect((await del(u.sub, a)).status).toBe(503);
    expect(kc.credentials.get(u.sub)).toHaveLength(2);
    expect((await del(u.sub, a)).status).toBe(200);
  });

  it('503 when this server has no Keycloak service account', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    const res = await call('DELETE', `/api/users/me/passkeys/${a}`, { sub: u.sub, headers: { ...ME, ...fresh() }, env: { ...kc.env, KEYCLOAK_RECOVERY_CLIENT_SECRET: '' } });
    expect(res.status).toBe(503);
    expect(kc.calls.filter((c) => c.stage === 'credentials')).toEqual([]);
  });

  it('the lease is released after a failure (the next request is not blocked)', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    kc.fail('credentials', '500', 1);
    expect((await del(u.sub, a)).status).toBe(503);
    expect((await testPool().query('SELECT count(*)::int AS n FROM credential_leases')).rows[0].n).toBe(0);
  });
});

describe('DELETE /api/users/me/passkeys/:id: concurrency', () => {
  it('two parallel deletes of the last two passkeys: exactly one passes, one passkey is left', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    const b = kc.addCredential(u.sub, PASSKEY);
    const [r1, r2] = await Promise.all([del(u.sub, a), del(u.sub, b)]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    expect(kc.credentials.get(u.sub)).toHaveLength(1);
    const loser = r1.status === 409 ? r1 : r2;
    expect(['passkey_busy', 'last_passkey']).toContain((loser.body as { code: string }).code);
  });

  it('many parallel deletes of three passkeys never leave an account without one', async () => {
    const u = await signUp();
    const ids = [kc.addCredential(u.sub, PASSKEY), kc.addCredential(u.sub, PASSKEY), kc.addCredential(u.sub, PASSKEY)];
    const results = await Promise.all(ids.map((id) => del(u.sub, id)));
    expect(results.filter((r) => r.status === 200).length).toBeGreaterThanOrEqual(1);
    expect(kc.credentials.get(u.sub)!.length).toBeGreaterThanOrEqual(1);
  });

  it('a live lease blocks (409 passkey_busy) and an expired one does not', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    const db = systemDb(kc.env)!; // fixture: a lease held by another request, written as the system
    expect(await acquireCredentialLease(db, u.id, 60_000)).toBe(true);
    const res = await del(u.sub, a);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'passkey_busy' });
    expect(kc.calls.filter((c) => c.stage === 'credential_delete')).toEqual([]);
    await testPool().query(`UPDATE credential_leases SET held_until = now() - interval '1 second'`);
    expect((await del(u.sub, a)).status).toBe(200);
  });
});

describe('DELETE /api/users/me/passkeys/:id: limits and logs', () => {
  it('429 after the per-user limit', async () => {
    __resetRateLimitsForTests();
    __setRateLimitingEnabledForTests(true);
    const u = await signUp();
    const bad = '00000000-0000-4000-8000-00000000dead';
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await del(u.sub, bad)).status);
    expect(statuses.slice(0, 10).every((s) => s === 404)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('no credential id, label or token reaches a log line', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    kc.fail('credential_delete', '500', 1);
    await del(u.sub, a); // failure path
    await del(u.sub, a); // success path
    await del(u.sub, '22222222-2222-4222-8222-222222222222'); // not found
    const all = logs.join('\n');
    expect(all).toContain('passkey_delete');
    expect(all).not.toContain(a);
    expect(all).not.toContain('secret-label');
    expect(all).not.toContain('fake-service-token');
    expect(all).not.toContain(u.sub);
  });
});

describe('DELETE /api/users/me/passkeys/:id: the "passkey removed" notice', () => {
  const sentTo = async () => {
    await __settleSecurityNoticesForTests();
    return mail.sent;
  };

  it('is sent once, to the account address, in Spanish by default, after a successful delete', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    expect((await del(u.sub, a)).status).toBe(200);
    const sent = await sentTo();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('ana@example.com');
    expect(sent[0]!.subject).toBe('Se quitó una passkey de tu cuenta de TPlan');
    expect(sent[0]!.text).toContain('Queda 1 passkey en la cuenta.');
    expect(sent[0]!.text).toContain('Si no fuiste vos');
  });

  it('follows Accept-Language and carries no credential id, token or user id', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    const res = await call('DELETE', `/api/users/me/passkeys/${a}`, { sub: u.sub, headers: { ...ME, ...fresh(), 'accept-language': 'en-US,en;q=0.9' }, env: kc.env });
    expect(res.status).toBe(200);
    const [m] = await sentTo();
    expect(m!.subject).toBe('A passkey was removed from your TPlan account');
    const everything = `${m!.subject}${m!.text}${m!.html}`;
    for (const secret of [a, u.sub, 'secret-label', 'fake-service-token']) expect(everything).not.toContain(secret);
  });

  it('a removal that needs no password still notifies (the last passkey of an account with a password)', async () => {
    const u = await signUp();
    kc.addCredential(u.sub, 'password');
    const a = kc.addCredential(u.sub, PASSKEY);
    expect((await del(u.sub, a)).status).toBe(200);
    const [m] = await sentTo();
    expect(m!.text).toContain('No quedan passkeys en la cuenta.');
  });

  it('is not sent when nothing was deleted: 409 last passkey, 409 busy, 404, 403 reauth, 503', async () => {
    const u = await signUp();
    const only = kc.addCredential(u.sub, PASSKEY);
    expect((await del(u.sub, only)).status).toBe(409);
    expect((await del(u.sub, '33333333-3333-4333-8333-333333333333')).status).toBe(404);
    expect((await del(u.sub, only, { 'x-test-iat': '4102444800' })).status).toBe(403);
    kc.addCredential(u.sub, PASSKEY);
    kc.fail('credential_delete', '500');
    expect((await del(u.sub, only)).status).toBe(503);
    kc.heal();
    const db = systemDb(kc.env)!; // fixture: a lease held by another request, written as the system
    expect(await acquireCredentialLease(db, u.id, 60_000)).toBe(true);
    expect((await del(u.sub, only)).status).toBe(409);
    expect(await sentTo()).toHaveLength(0);
  });

  it('a failing transport never changes the answer: the delete is done, 200, and the failure is logged without the address', async () => {
    mail.fail = true;
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    const res = await del(u.sub, a);
    expect(res.status).toBe(200);
    await __settleSecurityNoticesForTests();
    expect(kc.credentials.get(u.sub)).toHaveLength(1);
    const all = logs.join('\n');
    expect(all).toContain('passkey_delete.notice_failed');
    expect(all).not.toContain('ana@example.com');
  });

  it('two parallel deletes of the last two passkeys send exactly one notice', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    const b = kc.addCredential(u.sub, PASSKEY);
    await Promise.all([del(u.sub, a), del(u.sub, b)]);
    expect(await sentTo()).toHaveLength(1);
  });
});

// Roadmap 03: with STEPUP_REQUIRE_ACR on, removing a passkey needs a passkey step (acr 2), so a stolen password cannot
// strip the passkeys and then delete the account as a password-only one (decision 1).
describe('DELETE /api/users/me/passkeys/:id with the ACR step-up (roadmap 03)', () => {
  const delOn = (sub: string, credentialId: string, headers: Record<string, string>) =>
    call('DELETE', `/api/users/me/passkeys/${credentialId}`, { sub, headers: { ...ME, ...fresh(), ...headers }, env: { ...kc.env, STEPUP_REQUIRE_ACR: 'true' } as never });

  it.each([['no acr', {}], ['acr 1', { 'x-test-acr': '1' }], ['acr password', { 'x-test-acr': 'password' }]])(
    '403 step_up_required with %s: nothing deleted, Keycloak not asked',
    async (_label, extra) => {
      const u = await signUp();
      const a = kc.addCredential(u.sub, PASSKEY);
      kc.addCredential(u.sub, 'password');
      const res = await delOn(u.sub, a, extra);
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'step_up_required', acr_values: '2', max_age: 300 });
      expect(types(u.sub)).toEqual([PASSKEY, 'password']);
      expect(kc.count('credentials')).toBe(0);
    },
  );

  it.each([['2'], ['passkey']])('acr %j deletes, as before', async (acr) => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    expect((await delOn(u.sub, a, { 'x-test-acr': acr })).status).toBe(200);
  });

  it('off (the default): acr 1 still deletes', async () => {
    const u = await signUp();
    const a = kc.addCredential(u.sub, PASSKEY);
    kc.addCredential(u.sub, PASSKEY);
    expect((await del(u.sub, a, { ...fresh(), 'x-test-acr': '1' })).status).toBe(200);
  });
});
