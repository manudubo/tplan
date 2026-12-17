/**
 * Overhead of the row-level security policies of migration 0041 on the heavy routes (roadmap ficha 06).
 * Not part of the suite: it runs only with RLS_BENCH=1, prints a table and checks nothing but that every call
 * answered as expected. Same database, same seeded data, the two modes interleaved call by call:
 *   off = the suite's superuser, DB_RLS_CONTEXT off (what production runs today);
 *   ctx = the superuser (policies bypassed) with DB_RLS_CONTEXT on: the cost of the per-request connection alone;
 *   on  = a non-owner role, DB_RLS_CONTEXT on, RLS enabled on every protected table.
 *
 *   RLS_BENCH=1 BACKEND_TEST_WORKERS=1 npx vitest run src/db/rls-bench.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from './index';
import { call } from '../test-utils/app';
import { closeTestPool, insertUser, resetDb, testDatabaseUrl, testEnv, testPool } from '../test-utils/db';
import { asRlsTestRole, prepareRlsTemplate } from '../test-utils/rls-mode';

const RUN = process.env['RLS_BENCH'] === '1';
const ROUNDS = Number(process.env['RLS_BENCH_ROUNDS'] ?? 150);

let tripId = 0;
let destId = 0;
let dayId = 0;
const slug = '7f1c1d6e-5a7b-4c1e-9f00-00000000b3c4';

const envOff = () => testEnv({ DATABASE_URL: testDatabaseUrl(), DB_RLS_CONTEXT: 'false', DATABASE_URL_JOBS: '' });
const envCtx = () => testEnv({ DATABASE_URL: testDatabaseUrl(), DB_RLS_CONTEXT: 'true', DATABASE_URL_JOBS: testDatabaseUrl() });
const envOn = () => testEnv({ DATABASE_URL: asRlsTestRole(testDatabaseUrl()), DB_RLS_CONTEXT: 'true', DATABASE_URL_JOBS: testDatabaseUrl() });

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

describe.skipIf(!RUN)('RLS overhead on the heavy routes (RLS_BENCH=1)', () => {
  beforeAll(async () => {
    await resetDb();
    await prepareRlsTemplate(testDatabaseUrl());
    const me = await insertUser({ keycloak_id: 'kc-bench', email: 'bench@example.com' });
    const pool = testPool();
    // Other people's data, so the policies have rows to filter: 300 users with 3 trips of 4 destinations each.
    await pool.query(`INSERT INTO users (keycloak_id, email, name)
      SELECT 'kc-o' || g, 'o' || g || '@example.com', 'O' || g FROM generate_series(1, 300) g`);
    await pool.query(`INSERT INTO trips (user_id, name) SELECT u.id, 'T' || g FROM users u, generate_series(1, 3) g WHERE u.keycloak_id LIKE 'kc-o%'`);
    await pool.query(`INSERT INTO destinations (trip_id, city_name, country, order_index)
      SELECT t.id, 'C' || g, 'Japan', g FROM trips t, generate_series(1, 4) g`);
    // My own: 20 trips, a shared one with 3 collaborators, and the big one: 25 destinations x 6 days x 8 activities.
    await pool.query(`INSERT INTO trips (user_id, name) SELECT $1, 'Mine ' || g FROM generate_series(1, 20) g`, [me.id]);
    const big = await pool.query<{ id: number }>(
      `INSERT INTO trips (user_id, name, is_public, public_slug) VALUES ($1, 'Big', true, $2) RETURNING id`,
      [me.id, slug],
    );
    tripId = big.rows[0]!.id;
    await pool.query(`INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, accepted_at)
      SELECT $1, u.id, CASE WHEN row_number() OVER () = 1 THEN 'editor' ELSE 'viewer' END, $2, now()
      FROM users u WHERE u.keycloak_id IN ('kc-o1', 'kc-o2', 'kc-o3')`, [tripId, me.id]);
    await pool.query(`INSERT INTO destinations (trip_id, city_name, country, order_index)
      SELECT $1, 'Big ' || g, 'Japan', g FROM generate_series(1, 25) g`, [tripId]);
    await pool.query(`INSERT INTO hotels (destination_id, name) SELECT id, 'H' || id FROM destinations WHERE trip_id = $1`, [tripId]);
    await pool.query(`INSERT INTO days (destination_id, date)
      SELECT d.id, date '2027-01-01' + (d.order_index * 6 + g) FROM destinations d, generate_series(0, 5) g WHERE d.trip_id = $1`, [tripId]);
    await pool.query(`INSERT INTO activities (day_id, name, order_index)
      SELECT dy.id, 'A' || g, g FROM days dy JOIN destinations d ON d.id = dy.destination_id, generate_series(1, 8) g WHERE d.trip_id = $1`, [tripId]);
    const first = await pool.query<{ dest: number; day: number }>(
      `SELECT d.id AS dest, dy.id AS day FROM destinations d JOIN days dy ON dy.destination_id = d.id
        WHERE d.trip_id = $1 ORDER BY d.order_index, dy.date LIMIT 1`,
      [tripId],
    );
    destId = first.rows[0]!.dest;
    dayId = first.rows[0]!.day;
    await pool.query('ANALYZE');
  }, 120_000);

  afterAll(async () => {
    await closeDbPools();
    await closeTestPool();
  });

  it('prints p50 / p95 per route, RLS off, context only, on', async () => {
    const routes: { name: string; method: string; path: () => string; body?: unknown; status: number; sub?: string }[] = [
      { name: 'GET /api/trips (list)', method: 'GET', path: () => '/api/trips', status: 200 },
      { name: 'GET /api/trips/:id (1200 activities)', method: 'GET', path: () => `/api/trips/${tripId}`, status: 200 },
      { name: 'GET /api/public/trips/:slug', method: 'GET', path: () => `/api/public/trips/${slug}`, status: 200 },
      {
        name: 'POST activity',
        method: 'POST',
        path: () => `/api/trips/${tripId}/destinations/${destId}/days/${dayId}/activities`,
        body: { name: 'bench' },
        status: 201,
      },
    ];
    type Mode = 'off' | 'ctx' | 'on';
    const lines: string[] = ['route | off p50 / p95 | ctx p50 / p95 | on p50 / p95 | on vs off p95'];
    for (const r of routes) {
      const times: Record<Mode, number[]> = { off: [], ctx: [], on: [] };
      const once = async (mode: Mode) => {
        const env = mode === 'on' ? envOn() : mode === 'ctx' ? envCtx() : envOff();
        const sub = r.path().startsWith('/api/public') ? undefined : 'kc-bench';
        const t0 = performance.now();
        const res = await call(r.method, r.path(), { sub, body: r.body, env });
        const ms = performance.now() - t0;
        expect(res.status, `${r.name} ${mode}`).toBe(r.status);
        return ms;
      };
      for (let i = 0; i < 15; i++) {
        await once('off');
        await once('ctx');
        await once('on');
      }
      const orders: Mode[][] = [['off', 'ctx', 'on'], ['on', 'off', 'ctx'], ['ctx', 'on', 'off']];
      for (let i = 0; i < ROUNDS; i++) {
        const order = orders[i % 3]!;
        for (const m of order) times[m].push(await once(m));
      }
      const s = (a: number[]) => [...a].sort((x, y) => x - y);
      const off = s(times.off);
      const on = s(times.on);
      const ctx = s(times.ctx);
      const f = (a: number[]) => `${pct(a, 50).toFixed(1)} / ${pct(a, 95).toFixed(1)}`;
      const delta = ((pct(on, 95) - pct(off, 95)) / pct(off, 95)) * 100;
      lines.push(
        `${r.name} | ${f(off)} | ${f(ctx)} | ${f(on)} | ${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%`,
      );
      if (r.method === 'POST') await testPool().query(`DELETE FROM activities WHERE name = 'bench'`);
    }
    console.log(`\nRLS overhead, ${ROUNDS} rounds per mode, ms:\n${lines.join('\n')}\n`);
  }, 600_000);
});
