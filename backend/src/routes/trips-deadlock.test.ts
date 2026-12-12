import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

// Deterministic reproductions of the lock-order deadlocks (40P01) between a
// child write and a parent delete, found as intermittent 500s in
// tests/system/cross-phase.test.ts ("trip DELETE racing every kind of child
// write"). No timing luck: a second connection holds one lock, the request
// blocks on it, then the second connection asks for the lock the request
// holds, which closes the cycle. Postgres picks the request (the older
// waiter) as the victim after deadlock_timeout (1 s by default).
vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import type pg from 'pg';
import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, resetDb, testDatabaseUrl, testPool } from '../test-utils/db';

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const OWNER = 'owner';

async function post(path: string, body: unknown): Promise<number> {
  const res = await call('POST', path, { sub: OWNER, body });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return (res.body['data'] as { id: number }).id;
}

async function tree() {
  const tripId = await post('/api/trips', { name: 'T', start_date: '2026-03-01', end_date: '2026-03-10' });
  const destId = await post(`/api/trips/${tripId}/destinations`, {
    city_name: 'Kyoto',
    country: 'Japan',
    start_date: '2026-03-01',
    end_date: '2026-03-05',
  });
  const dayId = await post(`/api/trips/${tripId}/destinations/${destId}/days`, { date: '2026-03-02' });
  return { tripId, destId, dayId };
}

/** Wait until a backend of the test DB is blocked on a lock while running a statement starting with `prefix`. */
async function waitForBlocked(prefix: string): Promise<void> {
  const dbName = new URL(testDatabaseUrl()).pathname.slice(1);
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await testPool().query(
      `SELECT 1 FROM pg_stat_activity
        WHERE datname = $1 AND wait_event_type = 'Lock' AND left(query, $3) = $2`,
      [dbName, prefix, prefix.length],
    );
    if (rows.length > 0) return;
    if (Date.now() > deadline) throw new Error(`no backend blocked on "${prefix}"`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function sideTx(): Promise<pg.PoolClient> {
  const client = await testPool().connect();
  await client.query('BEGIN');
  return client;
}

describe('lock-order deadlocks are retried, never a 500', () => {
  // A child UPDATE locks its own row, then its trigger wants the parent row
  // FOR SHARE; a parent delete locks the parent, then cascades into the child.
  it('PATCH day vs a transaction that holds the destination and then deletes the day → 404 after the retry', async () => {
    const { tripId, destId, dayId } = await tree();
    const side = await sideTx();
    try {
      // Parent first (what a trip/destination DELETE does) ...
      await side.query('SELECT id FROM destinations WHERE id = $1 FOR UPDATE', [destId]);
      // ... the request locks the day row, then waits for the destination ...
      const pending = call('PATCH', `/api/trips/${tripId}/destinations/${destId}/days/${dayId}`, {
        sub: OWNER,
        body: { date: '2026-03-03' },
      });
      await waitForBlocked('update "days"');
      // ... and the cascade now wants the day row: a cycle, the request is the victim.
      await side.query('DELETE FROM days WHERE id = $1', [dayId]);
      await side.query('COMMIT');
      const res = await pending;
      expect(res.status, JSON.stringify(res.body)).toBe(404);
    } finally {
      await side.query('ROLLBACK').catch(() => undefined);
      side.release();
    }
  });

  // A destination INSERT used to take the per-trip advisory lock (BIZ-07 trigger) and then have its foreign key want
  // the trip row, while a trip DELETE held the trip row: a cycle. Since DB-03 (trip-write-lock.ts) a create takes the
  // trip row first, so it simply waits for the DELETE and then finds no trip (409 conflict, as M-09): no cycle.
  it('POST destination vs a transaction that holds the trip row and then wants the trip lock → 409, never a 500', async () => {
    const { tripId } = await tree();
    const side = await sideTx();
    try {
      await side.query('SELECT id FROM trips WHERE id = $1 FOR UPDATE', [tripId]);
      const pending = call('POST', `/api/trips/${tripId}/destinations`, {
        sub: OWNER,
        body: { city_name: 'Osaka', country: 'Japan', start_date: '2026-03-06', end_date: '2026-03-08' },
      });
      await waitForBlocked('SELECT user_id FROM trips');
      await side.query('SELECT pg_advisory_xact_lock(7002, $1)', [tripId]);
      await side.query('DELETE FROM trips WHERE id = $1', [tripId]);
      await side.query('COMMIT');
      const res = await pending;
      // The trip vanished: the foreign key reports it (409), not a 500.
      expect([404, 409], JSON.stringify(res.body)).toContain(res.status);
      expect(res.status).not.toBe(500);
    } finally {
      await side.query('ROLLBACK').catch(() => undefined);
      side.release();
    }
  });
});
