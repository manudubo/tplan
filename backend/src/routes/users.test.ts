import { describe, it, expect, vi, beforeEach, afterAll, afterEach } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { call, snapshotDb } from '../test-utils/app';
import { closeTestPool, insertTrip, insertUser, resetDb, testEnv, testPool } from '../test-utils/db';

beforeEach(resetDb);
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

async function userRow(sub: string) {
  const { rows } = await testPool().query('SELECT * FROM users WHERE keycloak_id = $1', [sub]);
  return rows;
}

describe('GET /api/users/me', () => {
  it('first call provisions the user → 201; later calls → 200 with the same row', async () => {
    const first = await call('GET', '/api/users/me', { sub: 'kc-a', headers: { 'x-test-name': 'Ana' } });
    expect(first.status).toBe(201);
    expect(first.body['data']).toMatchObject({ keycloak_id: 'kc-a', email: 'kc-a@example.com', name: 'Ana' });

    const second = await call('GET', '/api/users/me', { sub: 'kc-a', headers: { 'x-test-name': 'Ana' } });
    expect(second.status).toBe(200);
    expect((second.body['data'] as { id: number }).id).toBe((first.body['data'] as { id: number }).id);
    expect(await userRow('kc-a')).toHaveLength(1);
  });

  it('never sends the server-side security epoch to the client (RI-01)', async () => {
    await call('GET', '/api/users/me', { sub: 'kc-epoch' });
    // The fake token has iat 0: an epoch at 0 is set but does not revoke it.
    await testPool().query(`UPDATE users SET tokens_valid_after = to_timestamp(0) WHERE keycloak_id = 'kc-epoch'`);
    const res = await call('GET', '/api/users/me', { sub: 'kc-epoch' });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body['data'] as object)).not.toContain('tokens_valid_after');
  });

  it('never sends the claims order marker to the client either (F5)', async () => {
    const res = await call('GET', '/api/users/me', { sub: 'kc-claims' });
    expect(res.status).toBe(201);
    expect(Object.keys(res.body['data'] as object)).not.toContain('claims_issued_at');
    const patched = await call('PATCH', '/api/users/me', { sub: 'kc-claims', body: { name: 'Otra' } });
    expect(Object.keys((patched.body['data'] ?? {}) as object)).not.toContain('claims_issued_at');
  });

  it('8 concurrent first requests → exactly one 201, the rest 200, one row', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => call('GET', '/api/users/me', { sub: 'kc-race' })),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 200, 200, 200, 200, 200, 200, 201]);
    expect(await userRow('kc-race')).toHaveLength(1);
  });

  it('refreshes email/name from the token on later calls (BUG-08)', async () => {
    await call('GET', '/api/users/me', { sub: 'kc-a' });
    const res = await call('GET', '/api/users/me', {
      sub: 'kc-a',
      headers: { 'x-test-email': 'new@example.com', 'x-test-name': 'Renamed' },
    });
    expect(res.status).toBe(200);
    expect(res.body['data']).toMatchObject({ email: 'new@example.com', name: 'Renamed' });
  });

  it('a token without an email claim provisions the user with an empty email', async () => {
    const res = await call('GET', '/api/users/me', { sub: 'kc-noemail', headers: { 'x-test-email': '' } });
    expect(res.status).toBe(201);
    expect(res.body['data']).toMatchObject({ email: '' });
  });

  it('401 without authentication, nothing written', async () => {
    const before = await snapshotDb();
    expect((await call('GET', '/api/users/me')).status).toBe(401);
    expect(await snapshotDb()).toBe(before);
  });

  it('unreachable database → 500 JSON through the global handler, error logged (M-01)', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await call('GET', '/api/users/me', {
      sub: 'kc-a',
      env: testEnv({ DATABASE_URL: 'postgresql://nobody:x@127.0.0.1:1/none' }),
    });
    expect(res.status).toBe(500);
    expect(res.body['success']).toBe(false);
    expect(log).toHaveBeenCalled();
  });
});

describe('GET /api/users/me onboarding.is_new (new-user passkey campaign)', () => {
  const isNew = (body: Record<string, unknown>) =>
    (body['data'] as { onboarding?: { is_new?: unknown } }).onboarding?.is_new;

  it('true on the provisioning call and while the account is younger than the window', async () => {
    const first = await call('GET', '/api/users/me', { sub: 'kc-new' });
    expect(first.status).toBe(201);
    expect(isNew(first.body)).toBe(true);
    const again = await call('GET', '/api/users/me', { sub: 'kc-new' });
    expect(again.status).toBe(200);
    expect(isNew(again.body)).toBe(true);
  });

  it('false for an account older than the window', async () => {
    const created_at = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await insertUser({ keycloak_id: 'kc-old-user', created_at });
    const res = await call('GET', '/api/users/me', { sub: 'kc-old-user' });
    expect(res.status).toBe(200);
    expect(isNew(res.body)).toBe(false);
  });

  it('is derived, never stored: no column and no preferences write', async () => {
    await call('GET', '/api/users/me', { sub: 'kc-derived' });
    const [row] = await userRow('kc-derived');
    expect(row).not.toHaveProperty('onboarding');
    expect(row.preferences).toEqual({});
  });
});

describe('email conflicts (DATA-02)', () => {
  it('GET /me for a new subject whose email another account owns → 409 email_conflict, no row', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await insertUser({ keycloak_id: 'kc-old', email: 'ana@example.com' });

    const res = await call('GET', '/api/users/me', { sub: 'kc-new', headers: { 'x-test-email': 'ana@example.com' } });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, error: 'This address already has an account with a different sign-in. Contact the owner of this site.', code: 'email_conflict' });
    expect(await userRow('kc-new')).toHaveLength(0);
  });

  it('the same conflict through ensureUserProvisioned (e.g. GET /api/trips) → 409', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await insertUser({ keycloak_id: 'kc-old', email: 'ana@example.com' });
    const res = await call('GET', '/api/trips', { sub: 'kc-new', headers: { 'x-test-email': 'ANA@example.com' } });
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe('email_conflict');
  });

  it('an existing user whose Keycloak email now collides can still sign in (200, old email kept)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await insertUser({ keycloak_id: 'kc-b', email: 'bob@example.com' });
    await call('GET', '/api/users/me', { sub: 'kc-a' });

    const res = await call('GET', '/api/users/me', { sub: 'kc-a', headers: { 'x-test-email': 'bob@example.com' } });

    expect(res.status).toBe(200);
    expect(res.body['data']).toMatchObject({ keycloak_id: 'kc-a', email: 'kc-a@example.com' });
  });
});

describe('PATCH /api/users/me', () => {
  it('updates name / avatar / preferences of the caller only', async () => {
    const other = await insertUser({ keycloak_id: 'kc-b', name: 'Bob' });
    await call('GET', '/api/users/me', { sub: 'kc-a' });

    const res = await call('PATCH', '/api/users/me', {
      sub: 'kc-a',
      body: { name: 'Ana María', avatar_url: 'https://example.com/a.png', preferences: { theme: 'dark', langs: ['es', 'ja'] } },
    });
    expect(res.status).toBe(200);
    expect(res.body['data']).toMatchObject({
      name: 'Ana María',
      avatar_url: 'https://example.com/a.png',
      preferences: { theme: 'dark', langs: ['es', 'ja'] },
    });
    expect((await userRow('kc-b'))[0]).toMatchObject({ id: other.id, name: 'Bob' });
  });

  it('404 when the caller has never been provisioned (no row created)', async () => {
    const res = await call('PATCH', '/api/users/me', { sub: 'kc-ghost', body: { name: 'x' } });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, error: 'User not found' });
    expect(await userRow('kc-ghost')).toHaveLength(0);
  });

  it('a \\u0000 inside preferences → 422 (rejected by validation before jsonb), nothing written', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await call('GET', '/api/users/me', { sub: 'kc-a' });
    const before = await snapshotDb();
    const res = await call('PATCH', '/api/users/me', { sub: 'kc-a', body: { preferences: { note: 'a\u0000b' } } });
    expect(res.status).toBe(422);
    expect(res.body['code']).toBe('validation_error');
    expect(await snapshotDb()).toBe(before);
  });

  it('deeply nested / large preferences round-trip', async () => {
    await call('GET', '/api/users/me', { sub: 'kc-a' });
    let nested: Record<string, unknown> = { leaf: '葉 🍃' };
    for (let i = 0; i < 50; i++) nested = { [`k${i}`]: nested, list: [i, null, true] };
    const res = await call('PATCH', '/api/users/me', { sub: 'kc-a', body: { preferences: nested } });
    expect(res.status).toBe(200);
    expect((res.body['data'] as { preferences: unknown }).preferences).toEqual(nested);
  });

  it('422 for an invalid body, nothing written', async () => {
    await call('GET', '/api/users/me', { sub: 'kc-a' });
    const before = await snapshotDb();
    const res = await call('PATCH', '/api/users/me', { sub: 'kc-a', body: { name: 12 } });
    expect(res.status).toBe(422);
    expect(await snapshotDb()).toBe(before);
  });
});

describe('GET /api/users/me/trips', () => {
  it("returns only the caller's trips and provisions a new caller", async () => {
    const me = await insertUser({ keycloak_id: 'kc-a' });
    const other = await insertUser({ keycloak_id: 'kc-b' });
    const mine = await insertTrip(me.id);
    await insertTrip(other.id);

    const res = await call('GET', '/api/users/me/trips', { sub: 'kc-a' });
    expect(res.status).toBe(200);
    expect((res.body['data'] as { id: number }[]).map((t) => t.id)).toEqual([mine.id]);

    const fresh = await call('GET', '/api/users/me/trips', { sub: 'kc-new' });
    expect(fresh.status).toBe(200);
    expect(fresh.body['data']).toEqual([]);
    expect(await userRow('kc-new')).toHaveLength(1);
  });
});

describe('GET /api/users/me with API_STATUS_V2 (BE-08 point 4)', () => {
  const v2 = () => testEnv({ API_STATUS_V2: 'true' });

  it('flag on: the provisioning call is 200 too; that the row is new is onboarding.is_new', async () => {
    const first = await call('GET', '/api/users/me', { sub: 'kc-v2', env: v2() });
    expect(first.status).toBe(200);
    expect((first.body['data'] as { onboarding: { is_new: boolean } }).onboarding.is_new).toBe(true);
    expect(await userRow('kc-v2')).toHaveLength(1);
    expect((await call('GET', '/api/users/me', { sub: 'kc-v2', env: v2() })).status).toBe(200);
  });

  it('flag on: 8 concurrent first requests are all 200, one row', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => call('GET', '/api/users/me', { sub: 'kc-v2-race', env: v2() })));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(await userRow('kc-v2-race')).toHaveLength(1);
  });

  it('flag off, unset or not "true"/"1": the first call is still 201', async () => {
    for (const [i, API_STATUS_V2] of [undefined, '', 'false', 'yes', '0'].entries()) {
      const env = API_STATUS_V2 === undefined ? testEnv() : testEnv({ API_STATUS_V2 });
      expect((await call('GET', '/api/users/me', { sub: `kc-v1-${i}`, env })).status, String(API_STATUS_V2)).toBe(201);
    }
  });
});
