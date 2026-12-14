import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertActivity, insertDay, insertDestination, insertTrip, insertUser, resetDb, testPool } from '../test-utils/db';

// Audit 2026-12-12, SV-04: the trip's own facts, its expenses, its budget (base currency and rates) and the order of a
// day's places now carry a version (migration 0037). These tests replace if-match-unversioned.test.ts, which pinned the
// stop-gap (f221ee3): any If-Match there was refused with 400 `if_match_not_supported`. Now a version is compared, a stale
// one is 409 `stale_trip` and writes nothing, and every write answers the next version.

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const v = (n: number) => ({ 'If-Match': `"${n}"` });

async function world() {
  const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner' });
  const editor = await insertUser({ keycloak_id: 'editor', email: 'editor@example.com', name: 'editor' });
  const trip = await insertTrip(owner.id, { name: 'Before' });
  await testPool().query(
    `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by) VALUES ($1, $2, 'editor', 'accepted', $3)`,
    [trip.id, editor.id, owner.id],
  );
  const created = await call('POST', `/api/trips/${trip.id}/expenses`, {
    sub: 'owner',
    body: { kind: 'actual', category: 'food', description: 'Ramen', amount_minor: 1500, currency: 'JPY', paid_on: '2026-03-02' },
  });
  expect(created.status).toBe(201);
  const dest = await insertDestination(trip.id);
  const day = await insertDay(dest.id);
  const a = await insertActivity(day.id, { order_index: 0 });
  const b = await insertActivity(day.id, { order_index: 1 });
  return { tripId: trip.id, expenseId: (created.body['data'] as { id: number }).id, dest, day, a, b };
}

const one = async (sql: string, params: unknown[]) => (await testPool().query(sql, params)).rows[0];

describe('the trip is versioned (SV-04)', () => {
  it('two tabs: the second save based on the same version is 409 and does not overwrite the first', async () => {
    const { tripId } = await world();
    const first = await call('PATCH', `/api/trips/${tripId}`, { sub: 'owner', body: { name: 'Tab A' }, headers: v(1) });
    expect(first.status).toBe(200);
    expect(first.headers.get('etag')).toBe('"2"');
    expect((first.body['data'] as { version: number }).version).toBe(2);
    const second = await call('PATCH', `/api/trips/${tripId}`, { sub: 'owner', body: { name: 'Tab B' }, headers: v(1) });
    expect(second.status).toBe(409);
    expect(second.body['code']).toBe('stale_trip');
    expect((await one('SELECT name FROM trips WHERE id = $1', [tripId])).name).toBe('Tab A');
  });

  it('a delete based on an old view removes nothing', async () => {
    const { tripId } = await world();
    await call('PATCH', `/api/trips/${tripId}`, { sub: 'owner', body: { name: 'Renamed' } });
    const res = await call('DELETE', `/api/trips/${tripId}`, { sub: 'owner', headers: v(1) });
    expect(res.status).toBe(409);
    expect(await one('SELECT id FROM trips WHERE id = $1', [tripId])).toBeDefined();
  });

  it('revoking the share link moves the version on, so a stale "share again" cannot undo it', async () => {
    const { tripId } = await world();
    const revoked = await call('POST', `/api/trips/${tripId}/share/revoke`, { sub: 'owner' });
    expect((revoked.body['data'] as { version: number }).version).toBe(2);
    const res = await call('PATCH', `/api/trips/${tripId}`, { sub: 'owner', body: { is_public: true }, headers: v(1) });
    expect(res.status).toBe(409);
  });

  it('the public page and the GET of a member do not mix the counters: the public one has none', async () => {
    const { tripId } = await world();
    const shared = await call('PATCH', `/api/trips/${tripId}`, { sub: 'owner', body: { is_public: true } });
    const slug = (shared.body['data'] as { public_slug: string }).public_slug;
    const pub = await call('GET', `/api/public/trips/${slug}`);
    expect(pub.status).toBe(200);
    const data = pub.body['data'] as { version?: unknown; destinations: Array<{ days: Array<Record<string, unknown>> }> };
    expect(data.version).toBeUndefined();
    expect(data.destinations[0]!.days[0]!['order_version']).toBeUndefined();
    const own = (await call('GET', `/api/trips/${tripId}`, { sub: 'editor' })).body['data'] as {
      version: number;
      destinations: Array<{ days: Array<{ order_version: number }> }>;
    };
    expect(own.version).toBe(2);
    expect(own.destinations[0]!.days[0]!.order_version).toBe(1);
  });
});

describe('expenses and the budget are versioned (SV-04)', () => {
  it('an expense PATCH with a stale version is 409 and changes nothing; the current one bumps it', async () => {
    const { tripId, expenseId } = await world();
    const ok = await call('PATCH', `/api/trips/${tripId}/expenses/${expenseId}`, { sub: 'owner', body: { amount_minor: 1 }, headers: v(1) });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('etag')).toBe('"2"');
    const stale = await call('DELETE', `/api/trips/${tripId}/expenses/${expenseId}`, { sub: 'owner', headers: v(1) });
    expect(stale.status).toBe(409);
    expect(Number((await one('SELECT amount_minor FROM trip_expenses WHERE id = $1', [expenseId])).amount_minor)).toBe(1);
  });

  it('the base currency and the rates share one version', async () => {
    const { tripId } = await world();
    const base = await call('PUT', `/api/trips/${tripId}/budget`, { sub: 'owner', body: { base_currency: 'EUR' } });
    expect((base.body['data'] as { version: number }).version).toBe(1);
    const rate = await call('PUT', `/api/trips/${tripId}/budget/rates/USD`, { sub: 'owner', body: { rate_e8: 90_000_000, as_of: '2026-03-01' }, headers: v(1) });
    expect(rate.status).toBe(200);
    expect(rate.headers.get('etag')).toBe('"2"');
    // A tab that still holds version 1 changes the main currency: that would delete the rate it never saw.
    const stale = await call('PUT', `/api/trips/${tripId}/budget`, { sub: 'owner', body: { base_currency: 'JPY' }, headers: v(1) });
    expect(stale.status).toBe(409);
    const budget = (await call('GET', `/api/trips/${tripId}/budget`, { sub: 'owner' })).body['data'] as { base_currency: string; rates: unknown[]; version: number };
    expect(budget).toMatchObject({ base_currency: 'EUR', version: 2 });
    expect(budget.rates).toHaveLength(1);
  });

  it('a version for a budget that does not exist yet is stale', async () => {
    const { tripId } = await world();
    const res = await call('PUT', `/api/trips/${tripId}/budget`, { sub: 'owner', body: { base_currency: 'EUR' }, headers: v(1) });
    expect(res.status).toBe(409);
    expect((await call('GET', `/api/trips/${tripId}/budget`, { sub: 'owner' })).body['data']).toMatchObject({ base_currency: null, version: null });
  });

  it('without the header the same writes work as before', async () => {
    const { tripId, expenseId } = await world();
    expect((await call('PATCH', `/api/trips/${tripId}`, { sub: 'owner', body: { name: 'After' } })).status).toBe(200);
    expect((await call('PATCH', `/api/trips/${tripId}/expenses/${expenseId}`, { sub: 'owner', body: { amount_minor: 1 } })).status).toBe(200);
    expect((await call('DELETE', `/api/trips/${tripId}/expenses/${expenseId}`, { sub: 'owner' })).status).toBe(200);
    expect((await call('DELETE', `/api/trips/${tripId}`, { sub: 'owner' })).status).toBe(200);
  });
});

describe('the order of a day has its own version (SV-04)', () => {
  const reorder = (w: Awaited<ReturnType<typeof world>>, ids: number[], headers: Record<string, string> = {}, sub = 'editor') =>
    call('POST', `/api/trips/${w.tripId}/destinations/${w.dest.id}/days/${w.day.id}/activities/reorder`, { sub, body: { ordered_ids: ids }, headers });

  it('a reorder based on an old order is 409 and leaves the order as it is', async () => {
    const w = await world();
    const first = await reorder(w, [w.b.id, w.a.id], v(1));
    expect(first.status).toBe(200);
    expect(first.headers.get('etag')).toBe('"2"');
    const second = await reorder(w, [w.a.id, w.b.id], v(1));
    expect(second.status).toBe(409);
    const { rows } = await testPool().query('SELECT id FROM activities WHERE day_id = $1 ORDER BY order_index', [w.day.id]);
    expect(rows.map((r) => r.id)).toEqual([w.b.id, w.a.id]);
  });

  it('an editor must say which order it saw (428)', async () => {
    const w = await world();
    expect((await reorder(w, [w.b.id, w.a.id])).status).toBe(428);
  });

  it('a drag and a label edit of the same day do not stale each other, nor the trip', async () => {
    const w = await world();
    expect((await reorder(w, [w.b.id, w.a.id], v(1))).status).toBe(200);
    const label = await call('PATCH', `/api/trips/${w.tripId}/destinations/${w.dest.id}/days/${w.day.id}`, {
      sub: 'editor',
      body: { label: 'Temples' },
      headers: v(w.day.version),
    });
    expect(label.status).toBe(200);
    expect((await reorder(w, [w.a.id, w.b.id], v(2))).status).toBe(200);
    expect((await call('PATCH', `/api/trips/${w.tripId}`, { sub: 'owner', body: { name: 'Same trip' }, headers: v(1) })).status).toBe(200);
  });

  it('a refused ordering does not move the version on', async () => {
    const w = await world();
    expect((await reorder(w, [w.a.id], v(1))).status).toBe(400);
    expect((await one('SELECT order_version FROM days WHERE id = $1', [w.day.id])).order_version).toBe(1);
  });
});
