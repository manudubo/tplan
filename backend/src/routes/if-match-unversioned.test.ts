import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertTrip, insertUser, resetDb, testPool } from '../test-utils/db';

// Audit 2026-12-12, SV-04: the trip's own facts, its expenses, its base currency and its rates have no version yet.
// An If-Match on them used to be accepted and silently ignored (with "999" the write went through). Now it is refused
// with 400 and nothing is written; without the header the routes work as before.

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const STALE = { 'If-Match': '"999"' };

async function world() {
  const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner' });
  const trip = await insertTrip(owner.id, { name: 'Before' });
  const created = await call('POST', `/api/trips/${trip.id}/expenses`, {
    sub: 'owner',
    body: { kind: 'actual', category: 'food', description: 'Ramen', amount_minor: 1500, currency: 'JPY', paid_on: '2026-03-02' },
  });
  expect(created.status).toBe(201);
  const expenseId = (created.body['data'] as { id: number }).id;
  return { tripId: trip.id, expenseId };
}

const one = async (sql: string, params: unknown[]) => (await testPool().query(sql, params)).rows[0];

describe('If-Match on a resource without a version is refused, not ignored', () => {
  it('PATCH /trips/:id with If-Match gives 400 and the name stays', async () => {
    const { tripId } = await world();
    const res = await call('PATCH', `/api/trips/${tripId}`, { sub: 'owner', body: { name: 'After' }, headers: STALE });
    expect(res.status).toBe(400);
    expect(res.body['code']).toBe('if_match_not_supported');
    expect((await one('SELECT name FROM trips WHERE id = $1', [tripId])).name).toBe('Before');
  });

  it('DELETE /trips/:id with If-Match gives 400 and the trip stays', async () => {
    const { tripId } = await world();
    const res = await call('DELETE', `/api/trips/${tripId}`, { sub: 'owner', headers: STALE });
    expect(res.status).toBe(400);
    expect(await one('SELECT id FROM trips WHERE id = $1', [tripId])).toBeDefined();
  });

  it('PATCH and DELETE of an expense with If-Match give 400 and change nothing', async () => {
    const { tripId, expenseId } = await world();
    const patched = await call('PATCH', `/api/trips/${tripId}/expenses/${expenseId}`, { sub: 'owner', body: { amount_minor: 1 }, headers: STALE });
    expect(patched.status).toBe(400);
    const deleted = await call('DELETE', `/api/trips/${tripId}/expenses/${expenseId}`, { sub: 'owner', headers: STALE });
    expect(deleted.status).toBe(400);
    expect(Number((await one('SELECT amount_minor FROM trip_expenses WHERE id = $1', [expenseId])).amount_minor)).toBe(1500);
  });

  it('the budget currency and rates refuse If-Match too', async () => {
    const { tripId } = await world();
    expect((await call('PUT', `/api/trips/${tripId}/budget`, { sub: 'owner', body: { base_currency: 'EUR' }, headers: STALE })).status).toBe(400);
    expect(
      (await call('PUT', `/api/trips/${tripId}/budget/rates/USD`, { sub: 'owner', body: { rate_e8: 1, as_of: '2026-03-01' }, headers: STALE })).status,
    ).toBe(400);
    expect((await call('DELETE', `/api/trips/${tripId}/budget/rates/USD`, { sub: 'owner', headers: STALE })).status).toBe(400);
  });

  it('without the header the same writes work as before', async () => {
    const { tripId, expenseId } = await world();
    expect((await call('PATCH', `/api/trips/${tripId}`, { sub: 'owner', body: { name: 'After' } })).status).toBe(200);
    expect((await call('PATCH', `/api/trips/${tripId}/expenses/${expenseId}`, { sub: 'owner', body: { amount_minor: 1 } })).status).toBe(200);
    expect((await call('DELETE', `/api/trips/${tripId}/expenses/${expenseId}`, { sub: 'owner' })).status).toBe(200);
    expect((await call('DELETE', `/api/trips/${tripId}`, { sub: 'owner' })).status).toBe(200);
  });
});
