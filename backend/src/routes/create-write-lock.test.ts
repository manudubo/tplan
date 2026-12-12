import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import type pg from 'pg';
import { closeDbPools } from '../db';
import { call, type CallResult } from '../test-utils/app';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { closeTestPool, insertDay, insertDestination, insertTrip, insertUser, resetDb, testPool } from '../test-utils/db';

// Audit 2026-12-12, DB-03 in creates and in the hotel upsert: a create used to check the caller's role in one statement
// and insert in another, and the hotel PUT read "is there a hotel?" before an upsert that replaced whatever was there.
// Each test holds, in another connection, the change that lands in that window and commits it while the request runs.
// Before the fix the request did not wait for it and wrote anyway.

beforeEach(async () => {
  await resetDb();
  __resetRateLimitsForTests();
  __setRateLimitingEnabledForTests(false);
});
afterEach(() => __setRateLimitingEnabledForTests(false));
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const person = (sub: string) => insertUser({ keycloak_id: sub, email: `${sub}@example.com`, name: sub, email_verified_at: new Date() });

async function setup() {
  const owner = await person('owner');
  const editor = await person('editor');
  const trip = await insertTrip(owner.id);
  await testPool().query(
    `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by) VALUES ($1, $2, 'editor', 'accepted', $3)`,
    [trip.id, editor.id, owner.id],
  );
  const dest = await insertDestination(trip.id);
  const day = await insertDay(dest.id);
  return { owner, editor, trip, dest, day };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run `change` in its own open transaction, start the request, give it time to reach its write, then commit the change.
 * Returns the request's answer.
 */
async function raceWith(change: (client: pg.PoolClient) => Promise<void>, request: () => Promise<CallResult>): Promise<CallResult> {
  const client = await testPool().connect();
  try {
    await client.query('BEGIN');
    await change(client);
    const pending = request();
    await sleep(250);
    await client.query('COMMIT');
    return await pending;
  } finally {
    client.release();
  }
}

const count = async (sql: string, params: unknown[]) => Number((await testPool().query(sql, params)).rows[0].n);

describe('creates re-check the permission under the trip lock (DB-03)', () => {
  const removeEditor = (s: Awaited<ReturnType<typeof setup>>) => async (client: pg.PoolClient) => {
    await client.query('DELETE FROM trip_collaborators WHERE trip_id = $1 AND user_id = $2', [s.trip.id, s.editor.id]);
  };

  it('a destination create by an editor removed while it runs creates nothing', async () => {
    const s = await setup();
    const res = await raceWith(removeEditor(s), () =>
      call('POST', `/api/trips/${s.trip.id}/destinations`, { sub: 'editor', body: { city_name: 'Late', country: 'Japan' } }),
    );
    expect(res.status).toBe(404);
    expect(await count(`SELECT count(*)::int AS n FROM destinations WHERE city_name = 'Late'`, [])).toBe(0);
  });

  it('a place create by an editor turned viewer while it runs creates nothing', async () => {
    const s = await setup();
    const res = await raceWith(
      async (client) => {
        await client.query(`UPDATE trip_collaborators SET role = 'viewer' WHERE trip_id = $1 AND user_id = $2`, [s.trip.id, s.editor.id]);
      },
      () =>
        call('POST', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days/${s.day.id}/activities`, {
          sub: 'editor',
          body: { name: 'Late place' },
        }),
    );
    expect(res.status).toBe(404);
    expect(await count(`SELECT count(*)::int AS n FROM activities WHERE name = 'Late place'`, [])).toBe(0);
  });

  it('a day create with an Idempotency-Key by a removed editor creates nothing and stores no answer', async () => {
    const s = await setup();
    const res = await raceWith(removeEditor(s), () =>
      call('POST', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days`, {
        sub: 'editor',
        body: { date: '2026-03-05' },
        headers: { 'Idempotency-Key': 'late-day-0001' },
      }),
    );
    expect(res.status).toBe(404);
    expect(await count(`SELECT count(*)::int AS n FROM days WHERE destination_id = $1`, [s.dest.id])).toBe(1);
    expect(await count(`SELECT count(*)::int AS n FROM idempotency_keys`, [])).toBe(0);
  });

  it('a current editor still creates', async () => {
    const s = await setup();
    const res = await call('POST', `/api/trips/${s.trip.id}/destinations`, { sub: 'editor', body: { city_name: 'Ok', country: 'Japan' } });
    expect(res.status).toBe(201);
  });
});

describe('the hotel PUT does not replace a hotel it never saw (DB-03)', () => {
  it('a hotel created while an editor creates one without If-Match gives 428 and keeps the first', async () => {
    const s = await setup();
    const res = await raceWith(
      async (client) => {
        // What a concurrent hotel PUT does now: the trip lock, then its insert.
        await client.query('SELECT 1 FROM trips WHERE id = $1 FOR NO KEY UPDATE', [s.trip.id]);
        await client.query(`INSERT INTO hotels (destination_id, name) VALUES ($1, 'First')`, [s.dest.id]);
      },
      () => call('PUT', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/hotel`, { sub: 'editor', body: { name: 'Second' } }),
    );
    expect(res.status).toBe(428);
    const { rows } = await testPool().query('SELECT name FROM hotels WHERE destination_id = $1', [s.dest.id]);
    expect(rows).toEqual([{ name: 'First' }]);
  });

  it('a hotel PUT by an editor removed while it runs writes nothing', async () => {
    const s = await setup();
    const res = await raceWith(
      async (client) => {
        await client.query('DELETE FROM trip_collaborators WHERE trip_id = $1 AND user_id = $2', [s.trip.id, s.editor.id]);
      },
      () => call('PUT', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/hotel`, { sub: 'editor', body: { name: 'Late' } }),
    );
    expect(res.status).toBe(404);
    expect(await count('SELECT count(*)::int AS n FROM hotels WHERE destination_id = $1', [s.dest.id])).toBe(0);
  });
});

describe('expense creates run under the trip lock (DB-03)', () => {
  it('an expense create by an owner who handed the trip over while it runs creates nothing', async () => {
    const s = await setup();
    const res = await raceWith(
      async (client) => {
        await client.query('UPDATE trips SET user_id = $1 WHERE id = $2', [s.editor.id, s.trip.id]);
      },
      () =>
        call('POST', `/api/trips/${s.trip.id}/expenses`, {
          sub: 'owner',
          body: { kind: 'planned', category: 'food', description: 'Late', amount_minor: 100, currency: 'JPY' },
        }),
    );
    expect(res.status).toBe(404);
    expect(await count('SELECT count(*)::int AS n FROM trip_expenses WHERE trip_id = $1', [s.trip.id])).toBe(0);
  });
});
