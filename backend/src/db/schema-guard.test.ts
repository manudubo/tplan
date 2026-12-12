import { describe, it, expect, vi, afterEach, afterAll, beforeEach } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools, getDb, type Db } from '.';
import { call } from '../test-utils/app';
import { closeTestPool, testDb, testEnv } from '../test-utils/db';
import { journalTags, scratchDbAt, type ScratchDb } from '../test-utils/migrations';
import {
  REQUIRED_SCHEMA_OBJECTS,
  SCHEMA_RECHECK_MS,
  checkSchemaReady,
  findMissingSchemaObjects,
  resetSchemaGuardCache,
} from './schema-guard';

// M1 (review): a Worker deployed before `db:migrate` must fail clearly — a 503
// with a stable code and a log line naming what is missing — instead of a
// 500 per request deep inside a query. Run against real databases migrated
// only part of the way, the state production would be in.

let scratch: ScratchDb | undefined;

const V0011 = ['column users.email_verified_at', 'column email_otp_codes.purpose', 'function otp_issue(purpose)'];
const V0013 = ['column users.tokens_valid_after'];
const V0014 = ['column trips.countries'];
const V0017 = ['column users.deletion_state'];
const V0018 = ['table transits'];
const V0020 = ['table trip_collaborators'];
const V0021 = ['table trip_calendar_feeds'];
const V0023 = ['table pending_recovery'];
const V0024 = ['column users.claims_issued_at'];
const V0025 = ['column trip_collaborators.expires_at'];
const V0026 = ['table invitation_blocks', 'column users.block_all_invitations'];
const V0027 = ['table trip_transfers'];
const V0028 = ['column activities.version'];
const V0029 = ['column users.collab_emails'];
const V0030 = ['column transits.price_minor', 'column trip_expenses.transit_id'];
const V0031 = ['table idempotency_keys'];
const V0032 = ['table activity_authors'];
const V0033 = ['table trip_covers'];

beforeEach(() => resetSchemaGuardCache());
afterEach(async () => {
  vi.restoreAllMocks();
  await closeDbPools();
  await scratch?.drop();
  scratch = undefined;
});
afterAll(async () => {
  await closeTestPool();
});

function scratchDb(): Db {
  return getDb(scratch!.url, 'pg');
}

describe('findMissingSchemaObjects', () => {
  it('reports pending recovery storage before migration 0023', async () => {
    scratch = await scratchDbAt('0022_credential_leases');
    expect(await findMissingSchemaObjects(scratchDb())).toEqual([...V0023, ...V0024, ...V0025, ...V0026, ...V0027, ...V0028, ...V0029, ...V0030, ...V0031, ...V0032, ...V0033]);
  });
  it('reports the claims column and everything after it before migration 0024', async () => {
    scratch = await scratchDbAt('0023_pending_recovery');
    expect(await findMissingSchemaObjects(scratchDb())).toEqual([...V0024, ...V0025, ...V0026, ...V0027, ...V0028, ...V0029, ...V0030, ...V0031, ...V0032, ...V0033]);
  });
  it('reports nothing on a fully migrated database', async () => {
    expect(await findMissingSchemaObjects(testDb())).toEqual([]);
  });

  it('reports every post-0006 object on a database migrated only to 0003', async () => {
    scratch = await scratchDbAt('0003_add_email_otp_codes');
    expect(await findMissingSchemaObjects(scratchDb())).toEqual([...REQUIRED_SCHEMA_OBJECTS]);
  });

  it('reports the 0007 index, 0008 triggers and 0009 function on a database at 0006', async () => {
    scratch = await scratchDbAt('0006_lat_lng_range_checks');
    expect(await findMissingSchemaObjects(scratchDb())).toEqual([
      'hotels_destination_id_idx (unique)',
      'trigger trips_biz07_date_coherence',
      'trigger destinations_biz07_date_coherence',
      'trigger days_biz07_date_coherence',
      'function otp_issue()',
      ...V0011,
      ...V0013,
      ...V0014, ...V0017, ...V0018, ...V0020, ...V0021, ...V0023, ...V0024, ...V0025, ...V0026, ...V0027, ...V0028, ...V0029, ...V0030, ...V0031, ...V0032, ...V0033,
    ]);
  });

  it('reports otp_issue() and the 0011 objects on a database at 0008', async () => {
    scratch = await scratchDbAt('0008_date_coherence');
    expect(await findMissingSchemaObjects(scratchDb())).toEqual(['function otp_issue()', ...V0011, ...V0013, ...V0014, ...V0017, ...V0018, ...V0020, ...V0021, ...V0023, ...V0024, ...V0025, ...V0026, ...V0027, ...V0028, ...V0029, ...V0030, ...V0031, ...V0032, ...V0033]);
  });

  it('reports exactly the 0011 objects (verified e-mail column, OTP purpose column + function) at 0010', async () => {
    scratch = await scratchDbAt('0010_reconcile_push_built_schema');
    expect(await findMissingSchemaObjects(scratchDb())).toEqual([...V0011, ...V0013, ...V0014, ...V0017, ...V0018, ...V0020, ...V0021, ...V0023, ...V0024, ...V0025, ...V0026, ...V0027, ...V0028, ...V0029, ...V0030, ...V0031, ...V0032, ...V0033]);
  });

  it.each([
    ['ALTER TABLE users DROP COLUMN email_verified_at', 'column users.email_verified_at'],
    ['ALTER TABLE email_otp_codes DROP COLUMN purpose', 'column email_otp_codes.purpose'],
    [
      'DROP FUNCTION otp_issue(integer, text, integer, integer, integer, text) CASCADE',
      'function otp_issue(purpose)',
    ],
  ])('a database missing one 0011 object is not ready: %s', async (ddl, name) => {
    scratch = await scratchDbAt(journalTags().at(-1)!);
    expect(await findMissingSchemaObjects(scratchDb())).toEqual([]);
    await scratch.pool.query(ddl);
    expect(await findMissingSchemaObjects(scratchDb())).toContain(name);
    const verdict = await checkSchemaReady(scratchDb(), 'k-0011');
    expect(verdict.ok).toBe(false);
  });

  it('a non-unique index with the right name does not satisfy ON CONFLICT and is reported', async () => {
    scratch = await scratchDbAt(journalTags().at(-1)!);
    await scratch.pool.query('DROP INDEX hotels_destination_id_idx');
    await scratch.pool.query('CREATE INDEX hotels_destination_id_idx ON hotels (destination_id)');
    expect(await findMissingSchemaObjects(scratchDb())).toEqual(['hotels_destination_id_idx (unique)']);
  });

  it('a trigger with the right name on the wrong table is reported', async () => {
    scratch = await scratchDbAt(journalTags().at(-1)!);
    await scratch.pool.query('DROP TRIGGER days_biz07_date_coherence ON days');
    await scratch.pool.query(
      `CREATE TRIGGER days_biz07_date_coherence BEFORE INSERT ON trips
       FOR EACH ROW EXECUTE FUNCTION biz07_trips_check()`,
    );
    expect(await findMissingSchemaObjects(scratchDb())).toEqual(['trigger days_biz07_date_coherence']);
  });

  it('otp_issue with a different signature is reported (the Worker calls the 5-arg form)', async () => {
    scratch = await scratchDbAt(journalTags().at(-1)!);
    await scratch.pool.query('DROP FUNCTION otp_issue(integer, text, integer, integer, integer) CASCADE');
    await scratch.pool.query(`CREATE FUNCTION otp_issue(integer) RETURNS int LANGUAGE sql AS 'SELECT 1'`);
    expect(await findMissingSchemaObjects(scratchDb())).toEqual(['function otp_issue()']);
  });
});

describe('checkSchemaReady (cached, not per request)', () => {
  function countingDb(inner: Db) {
    let calls = 0;
    const db = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === 'execute') {
          return (...args: unknown[]) => {
            calls++;
            return (target.execute as (...a: unknown[]) => unknown).apply(target, args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    return { db, calls: () => calls };
  }

  it('a ready database is checked once, then never again', async () => {
    const { db, calls } = countingDb(testDb());
    for (let i = 0; i < 5; i++) expect(await checkSchemaReady(db, 'k-ready')).toEqual({ ok: true });
    expect(calls()).toBe(1);
  });

  it('concurrent first requests share one check', async () => {
    const { db, calls } = countingDb(testDb());
    const results = await Promise.all(Array.from({ length: 10 }, () => checkSchemaReady(db, 'k-burst')));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(calls()).toBe(1);
  });

  it('a missing result is cached for SCHEMA_RECHECK_MS, then re-checked (recovers after migrate)', async () => {
    scratch = await scratchDbAt('0006_lat_lng_range_checks');
    const { db, calls } = countingDb(scratchDb());
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect((await checkSchemaReady(db, 'k-miss')).ok).toBe(false);
    expect((await checkSchemaReady(db, 'k-miss')).ok).toBe(false);
    expect(calls()).toBe(1);

    await scratch.migrateToLatest();
    now += SCHEMA_RECHECK_MS - 1;
    expect((await checkSchemaReady(db, 'k-miss')).ok).toBe(false);
    expect(calls()).toBe(1);

    now += 2;
    expect(await checkSchemaReady(db, 'k-miss')).toEqual({ ok: true });
    expect(calls()).toBe(2);
  });

  it('a failing check (DB unreachable) is not cached and does not block the request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let calls = 0;
    const broken = {
      execute: async () => {
        calls++;
        throw new Error('connect ECONNREFUSED');
      },
    } as unknown as Db;
    expect(await checkSchemaReady(broken, 'k-down')).toEqual({ ok: true, unverified: true });
    expect(await checkSchemaReady(broken, 'k-down')).toEqual({ ok: true, unverified: true });
    expect(calls).toBe(2);
    expect(warn).toHaveBeenCalled();
  });
});

describe('Worker on an unmigrated database (dbMiddleware)', () => {
  it('recovery confirmation at migration 0022 returns 503 before accessing the missing table', async () => {
    scratch = await scratchDbAt('0022_credential_leases');
    const res = await call('POST', '/api/auth/recovery/confirm', {
      body: { email: 'pending@example.test', code: '123456', new_password: 'Long-Recovery-Password-1!' },
      env: testEnv({ DATABASE_URL: scratch.url }),
    });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, error: 'Service unavailable', code: 'schema_not_migrated' });
  });
  const ROUTES: [string, string, unknown?][] = [
    ['GET', '/api/users/me'],
    ['GET', '/api/trips'],
    ['POST', '/api/auth/otp-request'],
    ['PUT', '/api/trips/1/destinations/1/hotel', { name: 'H' }],
    ['GET', '/api/public/trips/00000000-0000-0000-0000-000000000000'],
  ];

  it.each(['0003_add_email_otp_codes', '0006_lat_lng_range_checks'])(
    'at %s every DB route answers 503 schema_not_migrated and logs the missing objects',
    async (tag) => {
      scratch = await scratchDbAt(tag);
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const env = testEnv({ DATABASE_URL: scratch.url });
      for (const [method, path, body] of ROUTES) {
        const res = await call(method, path, { sub: 'someone', body, env });
        expect(res.status, `${method} ${path}`).toBe(503);
        expect(res.body).toMatchObject({
          success: false,
          error: 'Service unavailable',
          code: 'schema_not_migrated',
        });
      }
      const logged = log.mock.calls.map((c) => c.join(' ')).join('\n');
      expect(logged).toContain('schema_not_migrated');
      expect(logged).toContain('otp_issue');
      expect(logged).toContain('hotels_destination_id_idx');
      // The client body never names schema objects.
      // Nothing was written: the guard runs before provisioning.
      const { rows } = await scratch.pool.query('SELECT count(*)::int AS n FROM users');
      expect(rows[0].n).toBe(0);
    },
  );

  it('unauthenticated requests still get 401 (auth runs before the guard)', async () => {
    scratch = await scratchDbAt('0003_add_email_otp_codes');
    const res = await call('GET', '/api/trips', { env: testEnv({ DATABASE_URL: scratch.url }) });
    expect(res.status).toBe(401);
  });

  it('serves normally once migrated', async () => {
    const res = await call('GET', '/api/users/me', { sub: 'guard-ok' });
    expect(res.status).toBe(201);
  });
});

// GET /api/health/ready (which uses checkSchemaReady) is covered in routes/health-ready.test.ts.
