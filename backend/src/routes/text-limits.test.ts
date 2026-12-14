import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertDay, insertDestination, insertTrip, insertUser, resetDb, testPool } from '../test-utils/db';

// SV-03 / BE-02 (docs/audits/2026-12-12-auditoria-completa, annex 12, check 5a): the audit stored 900 KB in a trip
// description and in activity notes, and 100 KB URLs, through the API. Each of those requests now gets 422 and
// nothing is written.

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const big = 'x'.repeat(900_000);
const bigUrl = `https://example.com/${'a'.repeat(100_000)}`;

async function setup() {
  const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', email_verified_at: new Date() });
  const trip = await insertTrip(owner.id, { name: 'Kyoto' });
  const dest = await insertDestination(trip.id);
  const day = await insertDay(dest.id);
  return { trip, day, acts: `/api/trips/${trip.id}/destinations/${dest.id}/days/${day.id}/activities` };
}

describe('SV-03 / BE-02: oversized text and URLs are refused by the API', () => {
  it('trip description of 900 KB: 422, the stored description is unchanged', async () => {
    const { trip } = await setup();
    const res = await call('PATCH', `/api/trips/${trip.id}`, { sub: 'owner', body: { description: big } });
    expect(res.status).toBe(422);
    const [row] = (await testPool().query('SELECT description FROM trips WHERE id = $1', [trip.id])).rows;
    expect(row.description).not.toBe(big);
  });

  it('activity notes of 900 KB and a 100 KB maps_url: 422, nothing inserted', async () => {
    const { acts } = await setup();
    expect((await call('POST', acts, { sub: 'owner', body: { name: 'A', notes: big } })).status).toBe(422);
    expect((await call('POST', acts, { sub: 'owner', body: { name: 'A', maps_url: bigUrl } })).status).toBe(422);
    expect((await testPool().query('SELECT count(*)::int AS n FROM activities')).rows[0].n).toBe(0);
  });

  it('avatar_url of 100 KB: 422', async () => {
    await setup();
    expect((await call('PATCH', '/api/users/me', { sub: 'owner', body: { avatar_url: bigUrl } })).status).toBe(422);
  });

  it('values at the limit are accepted', async () => {
    const { trip, acts } = await setup();
    expect((await call('PATCH', `/api/trips/${trip.id}`, { sub: 'owner', body: { description: 'd'.repeat(5000) } })).status).toBe(200);
    expect((await call('POST', acts, { sub: 'owner', body: { name: 'A', notes: 'n'.repeat(5000) } })).status).toBe(201);
  });
});
