import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import {
  closeTestPool,
  insertDestination,
  insertTrip,
  insertUser,
  resetDb,
  testEnv,
  testPool,
} from '../test-utils/db';
import { installFakeKeycloak, kcId, type FakeKeycloak } from '../test-utils/fake-keycloak';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { __setDeletionStepHookForTests, setDeletionLedger } from '../account/deletion';

// F1: signing up again after the account was deleted by hand in Keycloak, real Postgres, fake Keycloak.

let kc: FakeKeycloak;
let ledger: string[];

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

async function rowOf(sub: string) {
  return (await testPool().query('SELECT * FROM users WHERE keycloak_id = $1', [sub])).rows[0] as
    | { deletion_state: string | null; email: string; id: number }
    | undefined;
}

describe('F1: signing up again after the account was deleted by hand in Keycloak', () => {
  const TOKEN_EMAIL = { 'x-test-email': 'ana@example.com' };

  async function orphan() {
    const old = await insertUser({ keycloak_id: kcId(), email: 'ana@example.com', name: 'Ana' });
    const trip = await insertTrip(old.id);
    await insertDestination(trip.id);
    // not added to the fake Keycloak: the owner deleted it in the console
    return old;
  }

  it('a verified sign-up heals: the old row is erased (data too), the new account starts empty, the old id is in the ledger', async () => {
    const old = await orphan();
    const sub = kcId();
    kc.add(sub);
    const res = await call('GET', '/api/users/me', { sub, env: kc.env, headers: TOKEN_EMAIL });
    expect(res.status).toBe(201);
    expect((res.body['data'] as { email: string }).email).toBe('ana@example.com');
    expect((await rowOf(old.keycloak_id))?.deletion_state).toBe('deleted');
    expect((await testPool().query('SELECT count(*)::int AS n FROM trips')).rows[0].n).toBe(0);
    expect(ledger).toEqual([old.keycloak_id]);
    const trips = await call('GET', '/api/users/me/trips', { sub, env: kc.env, headers: TOKEN_EMAIL });
    expect(trips.body['data']).toEqual([]);
  });

  it('the same through any other route that provisions (GET /api/trips)', async () => {
    await orphan();
    const sub = kcId();
    kc.add(sub);
    const res = await call('GET', '/api/trips', { sub, env: kc.env, headers: TOKEN_EMAIL });
    expect(res.status).toBe(200);
  });

  it('an UNVERIFIED address stays a 409, and nothing is erased', async () => {
    const old = await orphan();
    const res = await call('GET', '/api/users/me', { sub: kcId(), env: kc.env, headers: { ...TOKEN_EMAIL, 'x-test-email-verified': 'false' } });
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe('email_conflict');
    expect((await rowOf(old.keycloak_id))?.deletion_state).toBeNull();
    expect((await testPool().query('SELECT count(*)::int AS n FROM trips')).rows[0].n).toBe(1);
    expect(kc.calls).toEqual([]);
  });

  it('a token with no e-mail_verified claim at all is also not enough', async () => {
    await orphan();
    const res = await call('GET', '/api/users/me', { sub: kcId(), env: kc.env, headers: { ...TOKEN_EMAIL, 'x-test-email-verified': 'missing' } });
    expect(res.status).toBe(409);
  });

  it('the REAL conflict (the old identity still exists in Keycloak) stays a 409 with the honest message, and nothing is erased', async () => {
    const old = await orphan();
    kc.add(old.keycloak_id);
    const res = await call('GET', '/api/users/me', { sub: kcId(), env: kc.env, headers: TOKEN_EMAIL });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      success: false,
      error: 'This address already has an account with a different sign-in. Contact the owner of this site.',
      code: 'email_conflict',
    });
    expect((await rowOf(old.keycloak_id))?.deletion_state).toBeNull();
    expect((await testPool().query('SELECT count(*)::int AS n FROM trips')).rows[0].n).toBe(1);
    expect(ledger).toEqual([]);
  });

  it('Keycloak down while deciding: 503 try_again_later, never a guess, nothing erased', async () => {
    const old = await orphan();
    kc.fail('get', '503');
    const res = await call('GET', '/api/users/me', { sub: kcId(), env: kc.env, headers: TOKEN_EMAIL });
    expect(res.status).toBe(503);
    expect(res.body['code']).toBe('service_unavailable');
    expect((await rowOf(old.keycloak_id))?.deletion_state).toBeNull();
    expect((await testPool().query('SELECT count(*)::int AS n FROM trips')).rows[0].n).toBe(1);
  });

  it('a server that cannot check (no service account) keeps the 409', async () => {
    const old = await orphan();
    const res = await call('GET', '/api/users/me', { sub: kcId(), env: testEnv(), headers: TOKEN_EMAIL });
    expect(res.status).toBe(409);
    expect((await rowOf(old.keycloak_id))?.deletion_state).toBeNull();
  });

  it('an erase that cannot finish right now is a 503 (retry), and the old row is already fenced', async () => {
    const old = await orphan();
    kc.fail('delete', '503');
    const res = await call('GET', '/api/users/me', { sub: kcId(), env: kc.env, headers: TOKEN_EMAIL });
    expect(res.status).toBe(503);
    expect((await rowOf(old.keycloak_id))?.deletion_state).toBe('erased');
    kc.heal();
    const retry = await call('GET', '/api/users/me', { sub: kcId(), env: kc.env, headers: TOKEN_EMAIL });
    expect(retry.status).toBe(201);
  });
});
