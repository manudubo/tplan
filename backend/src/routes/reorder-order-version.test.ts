import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

// Without interactive transactions (the Neon HTTP driver of the Workers deployment) nothing rolls a write back, so a
// test that wants that deployment's behaviour wraps the real handle like drizzle-orm/neon-http looks: `$client` is a
// function and `transaction` throws. `neon.on` switches the wrapper on for one test.
const neon = vi.hoisted(() => ({ on: false }));
vi.mock('../db', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db')>();
  return {
    ...real,
    getDb: (...args: Parameters<typeof real.getDb>) => {
      const db = real.getDb(...args);
      if (!neon.on) return db;
      return new Proxy(db, {
        get: (t, k) =>
          k === '$client'
            ? () => undefined
            : k === 'transaction'
              ? () => {
                  throw new Error('No transactions support in neon-http driver');
                }
              : Reflect.get(t, k),
      });
    },
  };
});

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertActivity, insertDay, insertDestination, insertTrip, insertUser, resetDb, testEnv, testPool } from '../test-utils/db';

// Code review of round 3, item 1: the reorder claims the day's order (bumps days.order_version) before it knows that
// the list is the day's places. A refused reorder (400 invalid_order, or 409 ordering_mismatch with API_STATUS_V2)
// must leave the counter where it was, or every other client holding the old ETag gets a spurious 409 on its next drag.
// On node-postgres the transaction already rolled the bump back; on a handle without transactions it stayed.

beforeEach(async () => {
  neon.on = false;
  await resetDb();
});
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const v = (n: number) => ({ 'If-Match': `"${n}"` });

async function world() {
  const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner' });
  const editor = await insertUser({ keycloak_id: 'editor', email: 'editor@example.com', name: 'editor' });
  const trip = await insertTrip(owner.id, { name: 'Trip' });
  await testPool().query(
    `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by) VALUES ($1, $2, 'editor', 'accepted', $3)`,
    [trip.id, editor.id, owner.id],
  );
  const dest = await insertDestination(trip.id);
  const day = await insertDay(dest.id);
  const a = await insertActivity(day.id, { order_index: 0 });
  const b = await insertActivity(day.id, { order_index: 1 });
  return { tripId: trip.id, dest, day, a, b };
}

type World = Awaited<ReturnType<typeof world>>;
const reorder = (w: World, ids: number[], headers: Record<string, string>, v2 = false) =>
  call('POST', `/api/trips/${w.tripId}/destinations/${w.dest.id}/days/${w.day.id}/activities/reorder`, {
    sub: 'editor',
    body: { ordered_ids: ids },
    headers,
    env: testEnv(v2 ? { API_STATUS_V2: 'true' } : {}),
  });
const orderVersion = async (w: World) =>
  (await testPool().query('SELECT order_version FROM days WHERE id = $1', [w.day.id])).rows[0].order_version as number;

describe.each([
  ['node-postgres (transaction)', false],
  ['a handle without transactions (Neon HTTP)', true],
])('a refused reorder leaves order_version unchanged, on %s', (_name, onNeon) => {
  it('API_STATUS_V2 off: 400 invalid_order, version and ETag of other clients still valid', async () => {
    const w = await world();
    neon.on = onNeon;
    const res = await reorder(w, [w.a.id], v(1));
    expect(res.status).toBe(400);
    expect(res.body['code']).toBe('invalid_order');
    expect(await orderVersion(w)).toBe(1);
    // Another client that saw version 1 can still reorder.
    expect((await reorder(w, [w.b.id, w.a.id], v(1))).status).toBe(200);
    expect(await orderVersion(w)).toBe(2);
  });

  it('API_STATUS_V2 on: 409 ordering_mismatch, version unchanged', async () => {
    const w = await world();
    neon.on = onNeon;
    const res = await reorder(w, [w.a.id, w.b.id, 999_999], v(1), true);
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe('ordering_mismatch');
    expect(await orderVersion(w)).toBe(1);
    expect((await reorder(w, [w.b.id, w.a.id], v(1), true)).status).toBe(200);
  });

  it('a reorder that succeeds moves the version on once', async () => {
    const w = await world();
    neon.on = onNeon;
    const res = await reorder(w, [w.b.id, w.a.id], v(1));
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"2"');
    expect(await orderVersion(w)).toBe(2);
  });
});
