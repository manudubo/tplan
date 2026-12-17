import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import app from '../index';
import { call, snapshotDb } from '../test-utils/app';
import {
  closeTestPool,
  insertActivity,
  insertDay,
  insertDestination,
  insertTrip,
  resetDb,
  testEnv,
  testPool,
} from '../test-utils/db';
import { installFakeKeycloak, kcId, type FakeKeycloak } from '../test-utils/fake-keycloak';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { __setDeletionStepHookForTests, setDeletionLedger } from '../account/deletion';

// ACC-01: DELETE /api/users/me against a real Postgres and a fake Keycloak.

let kc: FakeKeycloak;
let ledger: string[];
/** A token far in the future so the epoch set by the fence never refuses the retry of a test. */
const NEWER = '4102444800';
const fresh = (age = 10): Record<string, string> => ({ 'x-test-iat': NEWER, 'x-test-auth-age': String(age) });

beforeEach(async () => {
  await resetDb();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  kc = installFakeKeycloak();
  ledger = [];
  setDeletionLedger({ record: async (sub) => void (ledger.includes(sub) || ledger.push(sub)) });
});
afterEach(() => {
  __setDeletionStepHookForTests(undefined);
  __setRateLimitingEnabledForTests(false);
  setDeletionLedger(null);
  kc.uninstall();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

/** Provision through the API so the row is what a real sign-in makes. */
async function signUp(email = 'ana@example.com') {
  const sub = kcId();
  kc.add(sub);
  const res = await call('GET', '/api/users/me', { sub, env: kc.env, headers: { 'x-test-email': email, 'x-test-name': 'Ana' } });
  expect(res.status).toBe(201);
  return { sub, email, id: (res.body['data'] as { id: number }).id, h: { 'x-test-email': email, 'x-test-name': 'Ana' } };
}

const del = (sub: string, body: unknown, headers: Record<string, string> = fresh(), env = kc.env) =>
  call('DELETE', '/api/users/me', { sub, body, headers: { 'x-test-email': 'ana@example.com', 'x-test-name': 'Ana', ...headers }, env });

async function rowOf(sub: string) {
  return (await testPool().query('SELECT * FROM users WHERE keycloak_id = $1', [sub])).rows[0] as
    | { deletion_state: string | null; email: string; id: number }
    | undefined;
}

describe('DELETE /api/users/me: who may', () => {
  it('401 without a token, nothing touched', async () => {
    const before = await snapshotDb();
    const res = await call('DELETE', '/api/users/me', { body: { confirm: 'x' }, env: kc.env });
    expect(res.status).toBe(401);
    expect(await snapshotDb()).toBe(before);
    expect(kc.calls).toEqual([]);
  });

  it.each([
    ['no auth_time at all', {}],
    ['an auth_time older than 300 s', { 'x-test-auth-age': '301' }],
    ['an auth_time of a day ago', { 'x-test-auth-age': '86400' }],
    ['an auth_time that is not a number', { 'x-test-auth-time': 'abc' }],
    ['an auth_time an hour in the future', { 'x-test-auth-age': '-3600' }],
  ])('403 reauth_required with %s: nothing is touched', async (_label, extra) => {
    const u = await signUp();
    const before = await snapshotDb();
    const res = await del(u.sub, { confirm: u.email }, { 'x-test-iat': NEWER, ...extra });
    expect(res.status).toBe(403); // not 401: the SPA reads every 401 as a dead session
    expect(res.body).toMatchObject({ success: false, error: 'reauth_required', code: 'reauth_required' });
    expect(await snapshotDb()).toBe(before);
    expect(kc.calls).toEqual([]);
    expect(ledger).toEqual([]);
  });

  it('PRD-02: a confirmed deletion expires Keycloak\'s login hint (the deleted address on the next sign-in page); a refusal does not', async () => {
    const u = await signUp();
    const env = { ...kc.env, KEYCLOAK_ISSUER: 'https://app.example.org/auth/realms/japan-trip' };
    const request = (headers: Record<string, string>, body: unknown) => app.request('/api/users/me', {
      method: 'DELETE',
      headers: { 'x-test-sub': u.sub, 'x-test-email': u.email, 'x-test-name': 'Ana', 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }, env);
    const refused = await request(fresh(), { confirm: 'bob@example.com' });
    expect(refused.status).toBe(422);
    expect(refused.headers.get('set-cookie')).toBeNull();
    const done = await request(fresh(), { confirm: u.email });
    expect(done.status).toBe(200);
    const cookies = done.headers.get('set-cookie') ?? '';
    expect(cookies).toContain('KEYCLOAK_REMEMBER_ME=; Path=/auth/realms/japan-trip/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=None');
    expect(cookies).not.toContain(u.email);
  });

  describe('step-up with ACR (STEPUP_REQUIRE_ACR, docs/design/roadmap/03-step-up-acr-borrado.md)', () => {
    const on = () => ({ ...kc.env, STEPUP_REQUIRE_ACR: 'true' });
    /** An account that holds a passkey (and a password): decision 1 asks it for LoA 2. */
    async function withPasskey() {
      const u = await signUp();
      kc.addCredential(u.sub, 'webauthn-passwordless');
      kc.addCredential(u.sub, 'password');
      return u;
    }
    /** Nothing was changed: only the service account's token and the read of the account's credentials reached Keycloak. */
    const onlyReadCredentials = () => kc.calls.every((call) => call.stage === 'token' || (call.stage === 'credentials' && call.method === 'GET'));

    it('off (the default): a fresh password sign-in (acr 1) still deletes, as before, and Keycloak is not asked first', async () => {
      const u = await withPasskey();
      expect((await del(u.sub, { confirm: u.email }, { ...fresh(), 'x-test-acr': '1' })).status).toBe(200);
      expect(kc.count('credentials')).toBe(0);
    });

    // Changed with decision 1 (2026-12-17): these cases used an account without any credential; the 403 is now only for
    // an account that holds a passkey. The password-only cases are below.
    it.each([
      ['no acr', {}],
      ['acr 1 (password)', { 'x-test-acr': '1' }],
      ['acr 0 (SSO cookie)', { 'x-test-acr': '0' }],
      ['the name of level 1', { 'x-test-acr': 'password' }],
      ['an unknown name', { 'x-test-acr': 'gold' }],
    ])('passkey account: 403 step_up_required with %s, acr_values 2 and max_age, and nothing is touched', async (_label, extra) => {
      const u = await withPasskey();
      const before = await snapshotDb();
      const res = await del(u.sub, { confirm: u.email }, { ...fresh(), ...extra }, on());
      expect(res.status).toBe(403); // not 401, like reauth_required: the SPA reads every 401 as a dead session
      expect(res.body).toMatchObject({ code: 'step_up_required', success: false, acr_values: '2', max_age: 300 });
      expect(await snapshotDb()).toBe(before);
      expect(onlyReadCredentials()).toBe(true);
      expect(ledger).toEqual([]);
    });

    it('passkey account: step-up comes before the freshness check (one sign-in renews both)', async () => {
      const u = await withPasskey();
      const res = await del(u.sub, { confirm: u.email }, { 'x-test-iat': NEWER, 'x-test-auth-age': '3600', 'x-test-acr': '1' }, on());
      expect(res.body['code']).toBe('step_up_required');
    });

    it('passkey account: acr 2 with an old sign-in is still reauth_required', async () => {
      const u = await withPasskey();
      const res = await del(u.sub, { confirm: u.email }, { 'x-test-iat': NEWER, 'x-test-auth-age': '3600', 'x-test-acr': '2' }, on());
      expect(res.status).toBe(403);
      expect(res.body['code']).toBe('reauth_required');
    });

    it.each([['2'], ['passkey']])('passkey account: acr %j and a fresh sign-in delete', async (acr) => {
      const u = await withPasskey();
      expect((await del(u.sub, { confirm: u.email }, { ...fresh(), 'x-test-acr': acr }, on())).status).toBe(200);
      expect((await rowOf(u.sub))?.deletion_state).not.toBeNull();
    });

    it('a second-factor security key (webauthn) is not a passkey step in this realm: level 1, like a password', async () => {
      const u = await signUp();
      kc.addCredential(u.sub, 'webauthn');
      kc.addCredential(u.sub, 'password');
      expect((await del(u.sub, { confirm: u.email }, { ...fresh(), 'x-test-acr': '1' }, on())).status).toBe(200);
    });

    it.each([['1'], ['password'], ['2']])('decision 1, password-only account: a fresh password sign-in (acr %j) deletes', async (acr) => {
      const u = await signUp();
      kc.addCredential(u.sub, 'password');
      expect((await del(u.sub, { confirm: u.email }, { ...fresh(), 'x-test-acr': acr }, on())).status).toBe(200);
    });

    it('decision 1, password-only account: an SSO cookie (acr 0) or no acr is asked for level 1, not 2', async () => {
      const u = await signUp();
      kc.addCredential(u.sub, 'password');
      for (const extra of [{ 'x-test-acr': '0' }, {}] as Record<string, string>[]) {
        const res = await del(u.sub, { confirm: u.email }, { ...fresh(), ...extra }, on());
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ code: 'step_up_required', acr_values: '1', max_age: 300 });
      }
    });

    it('decision 1, password-only account: an old sign-in is still reauth_required (the password must be typed again)', async () => {
      const u = await signUp();
      kc.addCredential(u.sub, 'password');
      const res = await del(u.sub, { confirm: u.email }, { 'x-test-iat': NEWER, 'x-test-auth-age': '3600', 'x-test-acr': '1' }, on());
      expect(res.body['code']).toBe('reauth_required');
    });

    it('Keycloak cannot say which credentials the account has: 503, nothing touched (never a guess)', async () => {
      const u = await withPasskey();
      kc.fail('credentials', '500');
      const before = await snapshotDb();
      const res = await del(u.sub, { confirm: u.email }, { ...fresh(), 'x-test-acr': '1' }, on());
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ code: 'try_again_later' });
      expect(await snapshotDb()).toBe(before);
      expect(ledger).toEqual([]);
    });
  });

  it('a sign-in 299 seconds old is still fresh', async () => {
    const u = await signUp();
    expect((await del(u.sub, { confirm: u.email }, fresh(299))).status).toBe(200);
  });

  it.each([
    ['nothing typed', {}],
    ['an empty string', { confirm: '' }],
    ['only spaces', { confirm: '   ' }],
    ['another address', { confirm: 'bob@example.com' }],
    ['a prefix of the address', { confirm: 'ana@example' }],
    ['a number', { confirm: 42 }],
  ])('422 confirmation_mismatch when the typed e-mail is %s', async (_label, body) => {
    const u = await signUp();
    const res = await del(u.sub, body);
    expect(res.status).toBe(422);
    expect(res.body['code']).toBe('confirmation_mismatch');
    expect((await rowOf(u.sub))?.deletion_state).toBeNull();
    expect(kc.calls).toEqual([]);
  });

  it('a body that is not JSON at all is the same refusal, not a 500', async () => {
    const u = await signUp();
    const res = await call('DELETE', '/api/users/me', { sub: u.sub, rawBody: '{nope', headers: fresh(), env: kc.env });
    expect(res.status).toBe(422);
    expect(res.body['code']).toBe('confirmation_mismatch');
  });

  it('the typed address is compared ignoring case and spaces', async () => {
    const u = await signUp();
    expect((await del(u.sub, { confirm: '  ANA@Example.COM ' })).status).toBe(200);
  });

  it('an account with no e-mail confirms by typing DELETE', async () => {
    const sub = kcId();
    kc.add(sub);
    await call('GET', '/api/users/me', { sub, env: kc.env, headers: { 'x-test-email': '' } });
    const headers = { ...fresh(), 'x-test-email': '' };
    expect((await del(sub, { confirm: 'nope' }, headers)).status).toBe(422);
    expect((await del(sub, { confirm: 'delete' }, headers)).status).toBe(200);
  });

  it('a deployment that cannot finish the job refuses BEFORE changing anything (no service account, or no ledger in production)', async () => {
    const u = await signUp();
    const before = await snapshotDb();
    const noSecret = await del(u.sub, { confirm: u.email }, fresh(), testEnv());
    expect(noSecret.status).toBe(503);
    expect(noSecret.body['code']).toBe('try_again_later');

    setDeletionLedger(null);
    const noLedger = await del(u.sub, { confirm: u.email }, fresh(), { ...kc.env, ENVIRONMENT: 'production' });
    expect(noLedger.status).toBe(503);
    expect(await snapshotDb()).toBe(before);
    expect(kc.calls).toEqual([]);
  });

  it('the answer is never cacheable', async () => {
    const u = await signUp();
    const res = await app.request('/api/users/me', { method: 'DELETE', headers: { 'x-test-sub': u.sub, 'x-test-email': u.email, ...fresh(), 'Content-Type': 'application/json' }, body: JSON.stringify({ confirm: u.email }) }, kc.env);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});

describe('DELETE /api/users/me: the effect', () => {
  it('deletes the caller, and only the caller: 200 deleted, data and Keycloak user gone, the ledger has the id', async () => {
    const u = await signUp();
    const other = await signUp('bob@example.com');
    const trip = await insertTrip(u.id, { is_public: true });
    const dest = await insertDestination(trip.id);
    await insertActivity((await insertDay(dest.id)).id);
    await insertTrip(other.id);

    const res = await del(u.sub, { confirm: u.email });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, data: { state: 'deleted' } });

    expect((await rowOf(u.sub))?.deletion_state).toBe('deleted');
    expect((await testPool().query('SELECT count(*)::int AS n FROM trips WHERE user_id = $1', [u.id])).rows[0].n).toBe(0);
    expect(kc.users.has(u.sub)).toBe(false);
    expect(ledger).toEqual([u.sub]);
    expect((await testPool().query('SELECT count(*)::int AS n FROM trips WHERE user_id = $1', [other.id])).rows[0].n).toBe(1);
    expect(kc.users.has(other.sub)).toBe(true);
  });

  it('the share link answers 404 afterwards', async () => {
    const u = await signUp();
    const trip = await insertTrip(u.id, { is_public: true });
    const slug = (await testPool().query('SELECT public_slug FROM trips WHERE id = $1', [trip.id])).rows[0].public_slug as string;
    expect((await call('GET', `/api/public/trips/${slug}`, { env: kc.env })).status).toBe(200);
    await del(u.sub, { confirm: u.email });
    expect((await call('GET', `/api/public/trips/${slug}`, { env: kc.env })).status).toBe(404);
  });

  it('the person can send nobody else: there is no id in the request, the target is the token subject', async () => {
    const u = await signUp();
    const victim = await signUp('bob@example.com');
    const res = await call('DELETE', '/api/users/me?id=' + victim.id, {
      sub: u.sub,
      body: { confirm: u.email, id: victim.id, sub: victim.sub, user_id: victim.id },
      headers: { 'x-test-email': u.email, ...fresh() },
      env: kc.env,
    });
    expect(res.status).toBe(200);
    expect((await rowOf(victim.sub))?.deletion_state).toBeNull();
    expect(kc.users.has(victim.sub)).toBe(true);
  });

  it('there is no way to delete another account: other paths and verbs do not exist', async () => {
    const u = await signUp();
    for (const [method, path] of [
      ['DELETE', `/api/users/${u.id}`],
      ['DELETE', '/api/users'],
      ['POST', '/api/users/me/delete'],
      ['DELETE', '/api/admin/users/1'],
    ] as const) {
      const res = await call(method, path, { sub: u.sub, body: { confirm: u.email }, headers: fresh(), env: kc.env });
      expect([404, 405]).toContain(res.status);
    }
    expect((await rowOf(u.sub))?.deletion_state).toBeNull();
  });

  it('after the fence the old token is refused (401 token_revoked) and a fresh one gets 409 account_deleting everywhere', async () => {
    const u = await signUp();
    kc.fail('disable', '503');
    const res = await del(u.sub, { confirm: u.email });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ success: true, data: { state: 'deleting' } });
    expect((await rowOf(u.sub))?.deletion_state).toBe('deleting');

    // A token issued before the fence (the fake default iat is 0).
    const old = await call('GET', '/api/users/me', { sub: u.sub, env: kc.env });
    expect(old.status).toBe(401);
    expect(old.body['code']).toBe('token_revoked');

    const headers = { 'x-test-iat': NEWER };
    for (const [method, path] of [
      ['GET', '/api/users/me'],
      ['GET', '/api/users/me/trips'],
      ['GET', '/api/users/me/export'],
      ['GET', '/api/trips'],
      ['PATCH', '/api/users/me'],
    ] as const) {
      const r = await call(method, path, { sub: u.sub, env: kc.env, headers, ...(method === 'PATCH' ? { body: { name: 'x' } } : {}) });
      expect(r.status, `${method} ${path}`).toBe(409);
      expect(r.body['code']).toBe('account_deleting');
    }
  });

  it('202 when Keycloak is down, then the same person finishes it with a retry (no confirmation needed again)', async () => {
    const u = await signUp();
    await insertTrip(u.id);
    kc.fail('disable', '503');
    expect((await del(u.sub, { confirm: u.email })).status).toBe(202);
    kc.heal();
    // The e-mail is still on the row at this point, but a resumed request is not asked for it again.
    const retry = await call('DELETE', '/api/users/me', { sub: u.sub, env: kc.env, headers: { 'x-test-iat': NEWER, 'x-test-email': u.email } });
    expect(retry.status).toBe(200);
    expect((await rowOf(u.sub))?.deletion_state).toBe('deleted');
    expect(kc.users.has(u.sub)).toBe(false);
  });

  it('a retry after the data was erased also finishes (no re-authentication, no confirmation)', async () => {
    const u = await signUp();
    kc.fail('delete', '503');
    expect((await del(u.sub, { confirm: u.email })).status).toBe(202);
    expect((await rowOf(u.sub))?.deletion_state).toBe('erased');
    kc.heal();
    const retry = await call('DELETE', '/api/users/me', { sub: u.sub, env: kc.env, headers: { 'x-test-iat': NEWER } });
    expect(retry.status).toBe(200);
    expect(kc.users.has(u.sub)).toBe(false);
  });

  it('a crash after any step is a 500 that the next request repairs', async () => {
    const u = await signUp();
    __setDeletionStepHookForTests((s) => {
      if (s === 'erase') throw new Error('simulated crash');
    });
    expect((await del(u.sub, { confirm: u.email })).status).toBe(500);
    __setDeletionStepHookForTests(undefined);
    expect((await call('DELETE', '/api/users/me', { sub: u.sub, env: kc.env, headers: { 'x-test-iat': NEWER } })).status).toBe(200);
    expect(kc.users.has(u.sub)).toBe(false);
  });

  it('parallel requests: no 5xx, one outcome', async () => {
    const u = await signUp();
    const results = await Promise.all(Array.from({ length: 4 }, () => del(u.sub, { confirm: u.email })));
    for (const r of results) expect([200, 202, 401, 409]).toContain(r.status);
    expect(results.some((r) => r.status === 200)).toBe(true);
    expect(kc.users.has(u.sub)).toBe(false);
    expect(ledger).toEqual([u.sub]);
  });

  it('a stale token of a finished deletion neither re-creates the account nor writes the e-mail back', async () => {
    const u = await signUp();
    await del(u.sub, { confirm: u.email });
    const res = await call('GET', '/api/users/me', { sub: u.sub, env: kc.env, headers: { 'x-test-iat': NEWER, 'x-test-email': u.email } });
    expect(res.status).toBe(409);
    const rows = (await testPool().query('SELECT email, deletion_state FROM users')).rows;
    expect(rows).toEqual([{ email: `deleted-${u.id}@invalid`, deletion_state: 'deleted' }]);
  });

  it('the same person can sign up again with the same address and starts empty', async () => {
    const u = await signUp();
    await insertTrip(u.id);
    await del(u.sub, { confirm: u.email });
    const again = await signUp(u.email);
    expect(again.id).not.toBe(u.id);
    const trips = await call('GET', '/api/users/me/trips', { sub: again.sub, env: kc.env });
    expect(trips.status).toBe(200);
    expect(trips.body['data']).toEqual([]);
  });
});

describe('DELETE /api/users/me: rate limits', () => {
  it('3 per hour per person, 20 per hour for the whole service', async () => {
    const u = await signUp();
    __resetRateLimitsForTests();
    __setRateLimitingEnabledForTests(true);
    const wrong = () => del(u.sub, { confirm: 'no' });
    expect([(await wrong()).status, (await wrong()).status, (await wrong()).status]).toEqual([422, 422, 422]);
    const fourth = await wrong();
    expect(fourth.status).toBe(429);
    expect(fourth.body['error']).toBe('rate_limited');

    __resetRateLimitsForTests();
    const statuses: number[] = [];
    for (let i = 0; i < 22; i++) statuses.push((await del(`sub-${i}`, { confirm: 'no' })).status);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThan(0);
    expect(statuses.indexOf(429)).toBeGreaterThanOrEqual(10); // the per-IP bucket (10) answers first when all share an address
  });
});

