import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertTrip, insertUser, resetDb, testEnv, testPool } from '../test-utils/db';

// Code review of round 3, item 2: a versioned write (If-Match sent) that matches no row because the row went away is the
// route's own 404, not a stale-version 409/412. A stale version for a row that is still there stays 409, or 412 with
// API_STATUS_V2. Checked in both modes.

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const v = (n: number) => ({ 'If-Match': `"${n}"` });
const MODES = [
  ['API_STATUS_V2 off', false, 409],
  ['API_STATUS_V2 on', true, 412],
] as const;

describe.each(MODES)('expenses (%s)', (_name, v2, staleStatus) => {
  const env = testEnv(v2 ? { API_STATUS_V2: 'true' } : {});

  async function expense() {
    const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner' });
    const trip = await insertTrip(owner.id, { name: 'Trip' });
    const created = await call('POST', `/api/trips/${trip.id}/expenses`, {
      sub: 'owner',
      env,
      body: { kind: 'actual', category: 'food', description: 'Ramen', amount_minor: 1500, currency: 'JPY', paid_on: '2026-03-02' },
    });
    expect(created.status).toBe(201);
    return { path: `/api/trips/${trip.id}/expenses/${(created.body['data'] as { id: number }).id}` };
  }

  it('DELETE with the version of an expense already deleted is 404', async () => {
    const { path } = await expense();
    expect((await call('DELETE', path, { sub: 'owner', env, headers: v(1) })).status).toBe(200);
    const again = await call('DELETE', path, { sub: 'owner', env, headers: v(1) });
    expect(again.status).toBe(404);
    expect(again.body['code']).toBe('not_found');
  });

  it('PATCH with a version of an expense deleted meanwhile is 404', async () => {
    const { path } = await expense();
    await testPool().query('DELETE FROM trip_expenses');
    const res = await call('PATCH', path, { sub: 'owner', env, body: { amount_minor: 1 }, headers: v(1) });
    expect(res.status).toBe(404);
    expect(res.body['code']).toBe('not_found');
  });

  it('an old version of an expense that is still there stays stale', async () => {
    const { path } = await expense();
    expect((await call('PATCH', path, { sub: 'owner', env, body: { amount_minor: 2 }, headers: v(1) })).status).toBe(200);
    const patch = await call('PATCH', path, { sub: 'owner', env, body: { amount_minor: 3 }, headers: v(1) });
    expect(patch.status).toBe(staleStatus);
    expect(patch.body['code']).toBe('stale_trip');
    const del = await call('DELETE', path, { sub: 'owner', env, headers: v(1) });
    expect(del.status).toBe(staleStatus);
    expect(del.body['code']).toBe('stale_trip');
  });
});
