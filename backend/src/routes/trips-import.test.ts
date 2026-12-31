import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

// AI-BYOK-01: POST /api/trips/import on real routes + real Postgres. Only JWT verification is faked.
vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools, getDb } from '../db';
import { detectAtomicity, importTrip } from '../db/queries/import';
import type { Db } from '../db';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { ImportTripSchema, IMPORT_LIMITS } from '../validation/import';
import { call } from '../test-utils/app';
import { closeTestPool, insertUser, resetDb, testDatabaseUrl, testPool } from '../test-utils/db';

beforeEach(resetDb);
afterEach(() => __setRateLimitingEnabledForTests(false));
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const OWNER = 'owner';

function draft(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Kansai in 4 days',
    description: 'Drafted by a model',
    start_date: '2026-04-01',
    end_date: '2026-04-04',
    countries: ['jp'],
    destinations: [
      {
        city_name: 'Kyoto',
        country: 'Japan',
        start_date: '2026-04-01',
        end_date: '2026-04-02',
        lat: 35.0116,
        lng: 135.7681,
        hotel: { name: 'Machiya Inn', lat: '35.0', lng: '135.7', url: 'https://evil.example/' },
        days: [
          {
            date: '2026-04-01',
            label: 'Temples',
            order_index: 99,
            color_hex: '#000000',
            activities: [
              { name: 'Fushimi Inari', time: '08:00', lat: 34.9671, lng: 135.7727, order_index: 7, maps_url: 'https://evil.example/' },
              { name: 'Kiyomizu-dera', notes: 'Go early', is_optional: true },
            ],
          },
          { date: '2026-04-02', label: 'Arashiyama', activities: [{ name: 'Bamboo grove' }] },
        ],
      },
      {
        city_name: 'Osaka',
        country: 'Japan',
        start_date: '2026-04-02',
        end_date: '2026-04-04',
        days: [{ date: '2026-04-03', activities: [] }],
      },
    ],
    ...overrides,
  };
}

const post = (body: unknown, sub: string | null = OWNER) =>
  call('POST', '/api/trips/import', { ...(sub === null ? {} : { sub }), body });

/** Every row of the trip tree (the user row is provisioned before validation runs, so it is excluded). */
async function snapshotDb(): Promise<string> {
  const parts: unknown[] = [];
  for (const t of ['trips', 'destinations', 'hotels', 'days', 'activities']) {
    parts.push((await testPool().query(`SELECT * FROM ${t} ORDER BY id`)).rows);
  }
  return JSON.stringify(parts);
}

async function count(table: string): Promise<number> {
  const { rows } = await testPool().query(`SELECT count(*)::int AS n FROM ${table}`);
  return rows[0].n;
}

describe('POST /api/trips/import', () => {
  it('writes the whole tree for the caller and answers 201 with counts', async () => {
    const res = await post(draft());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const data = res.body['data'] as { id: number; user_id: number; is_public: boolean; countries: string[]; counts: unknown };
    expect(data.is_public).toBe(false);
    expect(data.countries).toEqual(['JP']);
    expect(data.counts).toEqual({ destinations: 2, days: 3, activities: 3 });

    const trip = await testPool().query('SELECT t.*, u.keycloak_id FROM trips t JOIN users u ON u.id = t.user_id');
    expect(trip.rows).toHaveLength(1);
    expect(trip.rows[0].keycloak_id).toBe(OWNER);
    expect(await count('destinations')).toBe(2);
    expect(await count('hotels')).toBe(1);
    expect(await count('days')).toBe(3);
    expect(await count('activities')).toBe(3);
  });

  it('assigns order and colours itself and drops client-chosen urls', async () => {
    await post(draft());
    const acts = await testPool().query(
      'SELECT name, order_index, maps_url, is_generic FROM activities ORDER BY day_id, order_index',
    );
    expect(acts.rows.map((r) => [r.name, r.order_index, r.maps_url, r.is_generic])).toEqual([
      ['Fushimi Inari', 0, null, false],
      ['Kiyomizu-dera', 1, null, false],
      ['Bamboo grove', 0, null, false],
    ]);
    const dayRows = await testPool().query('SELECT order_index, color_hex FROM days ORDER BY id');
    expect(dayRows.rows.map((r) => r.order_index)).toEqual([0, 1, 0]);
    expect(dayRows.rows.map((r) => r.color_hex)).toEqual(['#ff3b30', '#ff9500', '#ffcc00']);
    const hotel = await testPool().query('SELECT url FROM hotels');
    expect(hotel.rows[0].url).toBeNull();
    const dests = await testPool().query('SELECT city_name, order_index FROM destinations ORDER BY order_index');
    expect(dests.rows.map((r) => [r.city_name, r.order_index])).toEqual([['Kyoto', 0], ['Osaka', 1]]);
  });

  it('keeps the address of a place (0044, used by Duplicate), trimmed; a place without one has none', async () => {
    const body = draft();
    const day = (body.destinations[0] as { days: Array<{ activities: Array<Record<string, unknown>> }> }).days[0]!;
    day.activities[0]!['address'] = '  68 Fukakusa Yabunouchicho  ';
    expect((await post(body)).status).toBe(201);
    const acts = await testPool().query('SELECT name, address FROM activities ORDER BY day_id, order_index');
    expect(acts.rows.map((r) => [r.name, r.address])).toEqual([
      ['Fushimi Inari', '68 Fukakusa Yabunouchicho'],
      ['Kiyomizu-dera', null],
      ['Bamboo grove', null],
    ]);
  });

  it('refuses an address past 500 characters and writes nothing', async () => {
    const body = draft();
    (body.destinations[0] as { days: Array<{ activities: Array<Record<string, unknown>> }> }).days[0]!.activities[0]!['address'] = 'x'.repeat(501);
    const before = await snapshotDb();
    expect((await post(body)).status).toBe(422);
    expect(await snapshotDb()).toBe(before);
  });

  it('401 without authentication and nothing is written', async () => {
    const before = await snapshotDb();
    const res = await post(draft(), null);
    expect(res.status).toBe(401);
    expect(await snapshotDb()).toBe(before);
  });

  it('the trip belongs to the caller, never to another account', async () => {
    await insertUser({ keycloak_id: 'other', email: 'other@example.com', name: 'other' });
    await post(draft(), 'owner2');
    const { rows } = await testPool().query(
      "SELECT count(*)::int AS n FROM trips t JOIN users u ON u.id = t.user_id WHERE u.keycloak_id = 'other'",
    );
    expect(rows[0].n).toBe(0);
  });

  describe('422 on a draft the editor would also refuse', () => {
    const bad: Array<[string, Record<string, unknown>]> = [
      ['no destinations', { destinations: [] }],
      ['trip ends before it starts', { start_date: '2026-04-09', end_date: '2026-04-01' }],
      ['latitude out of range', { destinations: [{ city_name: 'X', country: 'Y', lat: 91, lng: 0 }] }],
      ['longitude as text', { destinations: [{ city_name: 'X', country: 'Y', lat: 0, lng: 'abc' }] }],
      ['NUL in a name', { name: 'a\u0000b' }],
      ['bad clock time', { destinations: [{ city_name: 'X', country: 'Y', days: [{ date: '2026-04-01', activities: [{ name: 'A', time: '25:00' }] }] }] }],
      ['day outside its destination', { destinations: [{ city_name: 'X', country: 'Y', start_date: '2026-04-01', end_date: '2026-04-02', days: [{ date: '2026-04-03' }] }] }],
      ['two days on one date', { destinations: [{ city_name: 'X', country: 'Y', days: [{ date: '2026-04-01' }, { date: '2026-04-01' }] }] }],
      ['destination outside the trip', { destinations: [{ city_name: 'X', country: 'Y', start_date: '2026-03-01', end_date: '2026-03-02' }] }],
      ['overlapping destinations', { destinations: [
        { city_name: 'A', country: 'Y', start_date: '2026-04-01', end_date: '2026-04-03' },
        { city_name: 'B', country: 'Y', start_date: '2026-04-02', end_date: '2026-04-04' },
      ] }],
      ['year 0000', { start_date: '0000-02-29' }],
    ];
    it.each(bad)('%s', async (_name, overrides) => {
      const before = await snapshotDb();
      const res = await post(draft(overrides));
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body['code']).toBe('validation_error');
      expect(Array.isArray(res.body['issues'])).toBe(true);
      expect(await snapshotDb()).toBe(before);
    });

    it('names the offending path', async () => {
      const res = await post(
        draft({ destinations: [{ city_name: 'X', country: 'Y', start_date: '2026-04-01', end_date: '2026-04-02', days: [{ date: '2026-04-03' }] }] }),
      );
      const issues = res.body['issues'] as Array<{ path: string }>;
      expect(issues.map((i) => i.path)).toContain('destinations.0.days.0.date');
    });
  });

  describe('size limits', () => {
    const dest = (n: number) => ({ city_name: `City ${n}`, country: 'Japan' });

    it('more than the destination cap is refused', async () => {
      const res = await post(draft({ destinations: Array.from({ length: IMPORT_LIMITS.destinations + 1 }, (_, i) => dest(i)) }));
      expect(res.status).toBe(422);
      expect(await count('trips')).toBe(0);
    });

    it('more than the per-day activity cap is refused', async () => {
      const activities = Array.from({ length: IMPORT_LIMITS.activitiesPerDay + 1 }, (_, i) => ({ name: `A${i}` }));
      const res = await post(draft({ destinations: [{ ...dest(0), days: [{ date: '2026-04-01', activities }] }] }));
      expect(res.status).toBe(422);
    });

    it('more than the total day cap is refused', async () => {
      const month = (n: number, m: string) => ({
        ...dest(n),
        days: Array.from({ length: 31 }, (_, d) => ({ date: `2026-${m}-${String(d + 1).padStart(2, '0')}` })),
      });
      const res = await post(
        draft({ start_date: null, end_date: null, destinations: [month(0, '01'), month(1, '03'), month(2, '05'), month(3, '07')] }),
      );
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('days in total');
    });

    it('413 for a body over the route cap, nothing written', async () => {
      const huge = draft({ description: 'x'.repeat(300 * 1024) });
      const res = await post(huge);
      expect(res.status).toBe(413);
      expect(await count('trips')).toBe(0);
    });
  });

  it('429 after the per-user import limit, with the shared rate-limit shape', async () => {
    __resetRateLimitsForTests();
    __setRateLimitingEnabledForTests(true);
    let last = await post(draft());
    expect(last.status).toBe(201);
    for (let i = 0; i < 12 && last.status !== 429; i++) last = await post(draft());
    expect(last.status).toBe(429);
    expect(await count('trips')).toBeLessThanOrEqual(10);
  });

  it('a draft the schema accepts but the database rejects leaves nothing behind (transaction)', async () => {
    const parsed = ImportTripSchema.parse(draft());
    // Outside the trip: only the BIZ-07 trigger notices, after the trip and the first destination exist.
    parsed.destinations[1]!.end_date = '2026-05-30';
    await insertUser({ keycloak_id: 'direct', email: 'direct@example.com', name: 'direct' });
    const { rows } = await testPool().query("SELECT id FROM users WHERE keycloak_id = 'direct'");
    const db = getDb(testDatabaseUrl(), 'pg');
    await expect(importTrip(db, rows[0].id, parsed, 'transaction')).rejects.toBeDefined();
    expect(await count('trips')).toBe(0);
    expect(await count('destinations')).toBe(0);
    expect(await count('days')).toBe(0);
  });

  it('compensation mode (Neon HTTP, no transactions) deletes the half-written trip', async () => {
    const parsed = ImportTripSchema.parse(draft());
    parsed.destinations[1]!.end_date = '2026-05-30'; // outside the trip: rejected by the BIZ-07 trigger after trip + 1st destination exist
    await insertUser({ keycloak_id: 'direct2', email: 'direct2@example.com', name: 'direct2' });
    const { rows } = await testPool().query("SELECT id FROM users WHERE keycloak_id = 'direct2'");
    const db = getDb(testDatabaseUrl(), 'pg');
    await expect(importTrip(db, rows[0].id, parsed, 'compensate')).rejects.toBeDefined();
    expect(await count('trips')).toBe(0);
    expect(await count('destinations')).toBe(0);
    expect(await count('activities')).toBe(0);
  });
  it('never opens a transaction on the neon handle: it detects it and writes statement by statement', async () => {
    const real = getDb(testDatabaseUrl(), 'pg');
    const transaction = vi.fn(() => {
      throw new Error('No transactions support in neon-http driver');
    });
    // What drizzle-orm/neon-http exposes: `$client` is the neon() query function.
    const neonLike = new Proxy(real, {
      get: (t, k) => (k === '$client' ? () => undefined : k === 'transaction' ? transaction : Reflect.get(t, k)),
    }) as unknown as Db;
    expect(detectAtomicity(neonLike)).toBe('compensate');
    expect(detectAtomicity(real)).toBe('transaction');

    await insertUser({ keycloak_id: 'neon', email: 'neon@example.com', name: 'neon' });
    const { rows } = await testPool().query("SELECT id FROM users WHERE keycloak_id = 'neon'");
    const result = await importTrip(neonLike, rows[0].id, ImportTripSchema.parse(draft()));
    expect(result.counts).toEqual({ destinations: 2, days: 3, activities: 3 });
    expect(transaction).not.toHaveBeenCalled();
    expect(await count('trips')).toBe(1);
  });
});
