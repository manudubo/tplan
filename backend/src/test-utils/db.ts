/**
 * Helpers for tests that run against the real ephemeral Postgres database
 * created by global-setup.ts (ARCH-06).
 *
 * Each vitest worker has its own clone of the migrated template database and runs its files one at a
 * time, so `resetDb()` in a beforeEach gives every test an empty schema while workers run in parallel.
 */
import { inject } from 'vitest';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../db/schema';
import type { Env } from '../types';
import { withDatabase, workerDatabaseName } from './global-setup';
import { asRlsTestRole } from './rls-mode';

export function testDatabaseUrl(): string {
  const poolId = Number(process.env['VITEST_POOL_ID'] ?? 1);
  if (!Number.isInteger(poolId) || poolId < 1 || poolId > inject('databaseWorkers')) {
    throw new Error(`No test database for worker ${process.env['VITEST_POOL_ID']} (have ${inject('databaseWorkers')})`);
  }
  return withDatabase(inject('databaseUrl'), workerDatabaseName(inject('databasePrefix'), poolId));
}

/** Worker env bound to the test database; `overrides` win. */
export function testEnv(overrides: Partial<Env> = {}): Env {
  // TEST_DB_RLS=1: the routes run as the non-owner role with the RLS switch on; jobs keep the superuser (BYPASSRLS).
  const rls = inject('rlsMode')
    ? { DATABASE_URL: asRlsTestRole(testDatabaseUrl()), DB_RLS_CONTEXT: 'true', DATABASE_URL_JOBS: testDatabaseUrl() }
    : { DATABASE_URL: testDatabaseUrl() };
  return {
    ...rls,
    DB_DRIVER: 'pg',
    // Local-dev semantics (Mailpit OTP fallback, localhost CORS) — Phase 26 SEC-08/23.
    ENVIRONMENT: 'development',
    KEYCLOAK_URL: 'http://localhost:8080',
    KEYCLOAK_REALM: 'japan-trip',
    VALID_AUDIENCES: 'japan-trip-frontend',
    KC_ADMIN_CLIENT_ID: 'japan-trip-worker',
    KC_ADMIN_CLIENT_SECRET: 'test-secret',
    OTP_SECRET: 'a3f8c2d1e4b7f0a9d6c3e8b1f4a7d0c2e5b8f3a6d9c0e3b6f1a4d7c0e3b6f1',
    ...overrides,
    // A test that points DATABASE_URL at another database (a scratch one) points the jobs handle there too.
    ...(inject('rlsMode') && overrides.DATABASE_URL && overrides.DATABASE_URL_JOBS === undefined
      ? { DATABASE_URL_JOBS: overrides.DATABASE_URL }
      : {}),
  };
}

let pool: pg.Pool | undefined;

/** Raw pool on the test database, for fixtures and assertions. */
export function testPool(): pg.Pool {
  pool ??= new pg.Pool({ connectionString: testDatabaseUrl(), max: 10 });
  return pool;
}

/** Drizzle (node-postgres) handle on the test database. */
export function testDb() {
  return drizzle(testPool(), { schema });
}

export async function closeTestPool(): Promise<void> {
  const p = pool;
  pool = undefined;
  await p?.end();
}

/** Empty every app table and restart ids — call in beforeEach. */
export async function resetDb(): Promise<void> {
  // The only background work the routes start is the optional notification e-mail after an invitation (COLLAB-02): a
  // fire-and-forget claim UPDATE. A TRUNCATE (ACCESS EXCLUSIVE) racing its queries deadlocks (40P01), so drain it first.
  // Imported lazily so a test that does not touch invitations loads nothing extra, and mocks of the module still apply.
  await (await import('../auth/collab-notice')).__settleCollabNoticesForTests();
  await testPool().query(
    `TRUNCATE users, trips, destinations, hotels, days, activities, email_otp_codes, otp_failures, pending_recovery, app_events, client_errors
     RESTART IDENTITY CASCADE`,
  );
}

// ---------------------------------------------------------------------------
// Fixtures — insert rows directly (bypassing the code under test)
// ---------------------------------------------------------------------------

let seq = 0;
const next = () => ++seq;

export async function insertUser(overrides: Partial<typeof schema.users.$inferInsert> = {}) {
  const n = next();
  const [row] = await testDb()
    .insert(schema.users)
    .values({ keycloak_id: `kc-${n}`, email: `user${n}@example.com`, name: `User ${n}`, ...overrides })
    .returning();
  return row!;
}

export async function insertTrip(
  userId: number,
  overrides: Partial<typeof schema.trips.$inferInsert> = {},
) {
  const [row] = await testDb()
    .insert(schema.trips)
    .values({ user_id: userId, name: `Trip ${next()}`, ...overrides })
    .returning();
  return row!;
}

export async function insertDestination(
  tripId: number,
  overrides: Partial<typeof schema.destinations.$inferInsert> = {},
) {
  const [row] = await testDb()
    .insert(schema.destinations)
    .values({ trip_id: tripId, city_name: `City ${next()}`, country: 'Japan', ...overrides })
    .returning();
  return row!;
}

export async function insertHotel(
  destinationId: number,
  overrides: Partial<typeof schema.hotels.$inferInsert> = {},
) {
  const [row] = await testDb()
    .insert(schema.hotels)
    .values({ destination_id: destinationId, name: `Hotel ${next()}`, ...overrides })
    .returning();
  return row!;
}

export async function insertDay(
  destinationId: number,
  overrides: Partial<typeof schema.days.$inferInsert> = {},
) {
  const [row] = await testDb()
    .insert(schema.days)
    .values({ destination_id: destinationId, date: '2026-03-01', ...overrides })
    .returning();
  return row!;
}

export async function insertActivity(
  dayId: number,
  overrides: Partial<typeof schema.activities.$inferInsert> = {},
) {
  const [row] = await testDb()
    .insert(schema.activities)
    .values({ day_id: dayId, name: `Activity ${next()}`, ...overrides })
    .returning();
  return row!;
}

/** An idea in the place bank of a trip (0039). */
export async function insertBankPlace(tripId: number, overrides: Partial<typeof schema.bankPlaces.$inferInsert> = {}) {
  const [row] = await testDb()
    .insert(schema.bankPlaces)
    .values({ trip_id: tripId, name: `Idea ${next()}`, ...overrides })
    .returning();
  return row!;
}

/** user → trip → destination (+hotel) → day → activity, all owned by one user. */
export async function insertTripTree(userOverrides: Partial<typeof schema.users.$inferInsert> = {}) {
  const user = await insertUser(userOverrides);
  const trip = await insertTrip(user.id);
  const dest = await insertDestination(trip.id);
  const hotel = await insertHotel(dest.id);
  const day = await insertDay(dest.id);
  const act = await insertActivity(day.id);
  return { user, trip, dest, hotel, day, act };
}
