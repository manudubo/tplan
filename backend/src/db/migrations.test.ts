import { readFileSync } from 'node:fs';
import { describe, it, expect, afterEach } from 'vitest';
import { journalTags, scratchDbAt, type ScratchDb } from '../test-utils/migrations';
import { pgErrorCode } from './pg-errors';

// Migrations "up" on databases that already hold data (the production case),
// using the real Drizzle migrator. Each test gets its own scratch database.

let db: ScratchDb | undefined;
afterEach(async () => {
  await db?.drop();
  db = undefined;
});

async function q(sql: string, params: unknown[] = []) {
  return (await db!.pool.query(sql, params)).rows;
}

async function seedUser(email: string, kc = email) {
  const [row] = await q(
    `INSERT INTO users (keycloak_id, email, name) VALUES ($1, $2, 'n') RETURNING id`,
    [kc, email],
  );
  return row.id as number;
}

describe('migration journal', () => {
  it('lists every SQL migration in order', () => {
    const tags = journalTags();
    expect(tags.slice(0, 8)).toEqual([
      '0000_initial',
      '0001_add_hotel_url_activity_time',
      '0002_add_public_slug',
      '0003_add_email_otp_codes',
      '0004_email_otp_codes_index',
      '0005_users_email_unique',
      '0006_lat_lng_range_checks',
      '0007_hotels_one_per_destination',
    ]);
  });

  it('re-running the migrator on an up-to-date database is a no-op', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    const before = await q('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations');
    await db.migrateToLatest();
    expect(await q('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations')).toEqual(before);
  });
});

describe('0004 email_otp_codes index (DATA-01)', () => {
  it('applies on a populated table and keeps every row', async () => {
    db = await scratchDbAt('0003_add_email_otp_codes');
    const u = await seedUser('a@example.com');
    await q(
      `INSERT INTO email_otp_codes (user_id, code_hash, expires_at, used_at)
       SELECT $1, 'h' || g, now() - (g || ' minutes')::interval, CASE WHEN g % 2 = 0 THEN now() END
       FROM generate_series(1, 500) g`,
      [u],
    );

    await db.migrateToLatest();

    expect(await q('SELECT count(*)::int AS n FROM email_otp_codes')).toEqual([{ n: 500 }]);
    const idx = await q(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'email_otp_codes_user_id_expires_at_idx'`,
    );
    expect(idx).toHaveLength(1);
  });
});

describe('0005 users.email unique (DATA-02)', () => {
  it('applies when emails are distinct, and tolerates many empty emails', async () => {
    db = await scratchDbAt('0004_email_otp_codes_index');
    await seedUser('a@example.com');
    await seedUser('b@example.com');
    await seedUser('', 'kc-empty-1');
    await seedUser('', 'kc-empty-2');

    await db.migrateToLatest();

    expect(await q(`SELECT 1 FROM pg_indexes WHERE indexname = 'users_email_unique_idx'`)).toHaveLength(1);
    expect(await q('SELECT count(*)::int AS n FROM users')).toEqual([{ n: 4 }]);
  });

  it.each([
    ['exact duplicates', 'dup@example.com', 'dup@example.com'],
    ['case-only duplicates', 'Dup@Example.com', 'dup@example.com'],
  ])('refuses to apply over %s, naming the key, and rolls back the whole run', async (_l, e1, e2) => {
    db = await scratchDbAt('0003_add_email_otp_codes');
    const keep = await seedUser(e1, 'kc-1');
    await seedUser(e2, 'kc-2');

    await expect(db.migrateToLatest()).rejects.toThrow();
    // Nothing from this run survived — not even 0004, applied in the same transaction.
    expect(await q(`SELECT indexname FROM pg_indexes WHERE indexname IN ('users_email_unique_idx', 'email_otp_codes_user_id_expires_at_idx')`)).toEqual([]);
    expect(await q('SELECT count(*)::int AS n FROM users')).toEqual([{ n: 2 }]);

    // Documented remedy: resolve the duplicate by hand, then re-run.
    await q(`DELETE FROM users WHERE id <> $1`, [keep]);
    await db.migrateToLatest();
    expect(await q(`SELECT 1 FROM pg_indexes WHERE indexname = 'users_email_unique_idx'`)).toHaveLength(1);
  });

  it('reports the offending key in the error', async () => {
    db = await scratchDbAt('0004_email_otp_codes_index');
    await seedUser('dup@example.com', 'kc-1');
    await seedUser('dup@example.com', 'kc-2');
    const err = (await db.migrateToLatest().then(() => null, (e: unknown) => e)) as Error;
    expect(pgErrorCode(err)).toBe('23505');
    const pgErr = (err.cause ?? err) as { detail?: string; message: string };
    expect(pgErr.message).toContain('users_email_unique_idx');
    expect(pgErr.detail).toContain('dup@example.com');
  });
});

describe('0006 lat/lng CHECK constraints (DATA-03)', () => {
  // [label, lat, lng, expected lat, expected lng] after migrating
  const CASES: [string, string | null, string | null, string | null, string | null][] = [
    ['valid', '35.6812362', '139.7671248', '35.6812362', '139.7671248'],
    ['boundaries', '-90', '180', '-90.0000000', '180.0000000'],
    ['both null', null, null, null, null],
    ['only lat', '45', null, '45.0000000', null],
    ['lat out of range', '95', '10', null, null],
    ['lng out of range', '10', '-200', null, null],
    ['swapped (lng in lat)', '139.7671248', '35.6812362', null, null],
    ['NaN lat', 'NaN', '10', null, null],
    ['null lat, bad lng', null, '500', null, null],
  ];

  it.each(['destinations', 'hotels', 'activities'])(
    '%s: clears both coordinates of out-of-range/NaN rows, keeps every other row as-is',
    async (table) => {
      db = await scratchDbAt('0005_users_email_unique');
      const u = await seedUser('a@example.com');
      const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 't') RETURNING id`, [u]);
      const [dest] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'c', 'j') RETURNING id`, [trip.id]);
      const [day] = await q(`INSERT INTO days (destination_id, date) VALUES ($1, '2026-03-01') RETURNING id`, [dest.id]);

      const ids: number[] = [];
      for (const [label, lat, lng] of CASES) {
        const [row] =
          table === 'destinations'
            ? await q(`INSERT INTO destinations (trip_id, city_name, country, lat, lng) VALUES ($1, $2, 'j', $3, $4) RETURNING id`, [trip.id, label, lat, lng])
            : table === 'hotels'
              ? // one destination per hotel: 0007 later allows only one hotel each
                await q(
                  `WITH d AS (INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, $2::varchar, 'j') RETURNING id)
                   INSERT INTO hotels (destination_id, name, lat, lng)
                   SELECT d.id, $2::varchar, $3::numeric, $4::numeric FROM d RETURNING id`,
                  [trip.id, label, lat, lng],
                )
              : await q(`INSERT INTO activities (day_id, name, lat, lng) VALUES ($1, $2, $3, $4) RETURNING id`, [day.id, label, lat, lng]);
        ids.push(row.id);
      }
      const countBefore = await q(`SELECT count(*)::int AS n FROM ${table}`);

      await db.migrateToLatest();

      expect(await q(`SELECT count(*)::int AS n FROM ${table}`)).toEqual(countBefore);
      for (const [i, [label, , , lat, lng]] of CASES.entries()) {
        const [row] = await q(`SELECT lat, lng FROM ${table} WHERE id = $1`, [ids[i]]);
        expect({ label, lat: row.lat, lng: row.lng }).toEqual({ label, lat, lng });
      }
      const [con] = await q(
        `SELECT convalidated FROM pg_constraint WHERE conname = $1`,
        [`${table}_lat_lng_range`],
      );
      expect(con).toEqual({ convalidated: true });
    },
  );
});

describe('0007 one hotel per destination', () => {
  it('keeps the newest hotel of each destination, leaves singletons alone, then enforces uniqueness', async () => {
    db = await scratchDbAt('0006_lat_lng_range_checks');
    const u = await seedUser('a@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 't') RETURNING id`, [u]);
    const [d1] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'd1', 'j') RETURNING id`, [trip.id]);
    const [d2] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'd2', 'j') RETURNING id`, [trip.id]);
    await q(`INSERT INTO hotels (destination_id, name) VALUES ($1, 'old'), ($1, 'mid'), ($1, 'newest'), ($2, 'only')`, [d1.id, d2.id]);

    await db.migrateToLatest();

    expect(await q(`SELECT destination_id, name FROM hotels ORDER BY destination_id`)).toEqual([
      { destination_id: d1.id, name: 'newest' },
      { destination_id: d2.id, name: 'only' },
    ]);
    await expect(q(`INSERT INTO hotels (destination_id, name) VALUES ($1, 'dup')`, [d1.id])).rejects.toMatchObject({
      code: '23505',
      constraint: 'hotels_destination_id_idx',
    });
  });
});

describe('0008 date coherence triggers (BIZ-07)', () => {
  it('applies over existing incoherent rows without touching them, then enforces the rules on new writes', async () => {
    db = await scratchDbAt('0007_hotels_one_per_destination');
    const u = await seedUser('a@example.com');
    const [trip] = await q(
      `INSERT INTO trips (user_id, name, start_date, end_date) VALUES ($1, 't', '2026-03-01', '2026-03-05') RETURNING id`,
      [u],
    );
    // Legacy data breaking every rule: outside the trip, overlapping, day outside.
    const [d1] = await q(
      `INSERT INTO destinations (trip_id, city_name, country, start_date, end_date)
       VALUES ($1, 'd1', 'j', '2026-02-01', '2026-03-03') RETURNING id`,
      [trip.id],
    );
    await q(
      `INSERT INTO destinations (trip_id, city_name, country, start_date, end_date) VALUES ($1, 'd2', 'j', '2026-03-02', '2026-03-04')`,
      [trip.id],
    );
    await q(`INSERT INTO days (destination_id, date) VALUES ($1, '1999-01-01')`, [d1.id]);

    await db.migrateToLatest();

    expect(await q(`SELECT count(*)::int AS n FROM destinations`)).toEqual([{ n: 2 }]);
    expect(await q(`SELECT count(*)::int AS n FROM days`)).toEqual([{ n: 1 }]);
    // Writes that do not touch dates still work on legacy rows...
    await q(`UPDATE destinations SET city_name = 'renamed', order_index = 3 WHERE id = $1`, [d1.id]);
    await q(`UPDATE days SET label = 'x' WHERE destination_id = $1`, [d1.id]);
    // ...date writes are checked, by direct SQL too (not only via the API).
    await expect(q(`INSERT INTO days (destination_id, date) VALUES ($1, '2026-03-04')`, [d1.id])).rejects.toMatchObject({
      code: 'DC001',
      column: 'date',
    });
    await expect(q(`UPDATE trips SET end_date = '2026-02-01' WHERE id = $1`, [trip.id])).rejects.toMatchObject({
      code: 'DC001',
      column: 'end_date',
    });
    const triggers = await q(`SELECT tgname FROM pg_trigger WHERE tgname LIKE '%biz07%' AND NOT tgisinternal ORDER BY tgname`);
    expect(triggers.map((t: { tgname: string }) => t.tgname)).toEqual([
      'days_biz07_date_coherence',
      'destinations_biz07_date_coherence',
      'trips_biz07_date_coherence',
    ]);
  });
});

describe('0011 email verification + OTP purposes', () => {
  const issue6 = (userId: number, purpose: string) =>
    q(`SELECT * FROM otp_issue($1::integer, 'h'::text, 600, 5, 3600, $2::text)`, [userId, purpose]);

  it('backfills every existing user as verified; later users start unverified', async () => {
    db = await scratchDbAt('0010_reconcile_push_built_schema');
    await seedUser('a@example.com');
    await seedUser('', 'no-email');
    await db.migrateToLatest();

    const rows = await q('SELECT id, email_verified_at FROM users ORDER BY id');
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.email_verified_at instanceof Date)).toBe(true);

    const b = await seedUser('b@example.com');
    const [fresh] = await q('SELECT email_verified_at FROM users WHERE id = $1', [b]);
    expect(fresh.email_verified_at).toBeNull();
  });

  it('existing OTP rows become purpose=login and keep their state; the 5-arg function still works', async () => {
    db = await scratchDbAt('0010_reconcile_push_built_schema');
    const u = await seedUser('a@example.com');
    await q(
      `INSERT INTO email_otp_codes (user_id, code_hash, expires_at, attempts) VALUES ($1, 'old', now() + interval '5 minutes', 3)`,
      [u],
    );
    await db.migrateToLatest();

    expect(await q('SELECT purpose, attempts, code_hash FROM email_otp_codes')).toEqual([
      { purpose: 'login', attempts: 3, code_hash: 'old' },
    ]);
    // The legacy pending login code still blocks a new login code through the old signature...
    const [legacy] = await q(`SELECT * FROM otp_issue($1::integer, 'x'::text, 600, 5, 3600)`, [u]);
    expect(legacy.status).toBe('otp_pending');
    // ...and issues one with the 'login' purpose for a user without one.
    const v = await seedUser('v@example.com');
    const [issued] = await q(`SELECT * FROM otp_issue($1::integer, 'x'::text, 600, 5, 3600)`, [v]);
    expect(issued.status).toBe('issued');
    expect(await q('SELECT purpose FROM email_otp_codes WHERE id = $1', [issued.otp_id])).toEqual([{ purpose: 'login' }]);
  });

  it('pending code and hourly cap are per (user, purpose); unknown purposes are rejected by the CHECK', async () => {
    db = await scratchDbAt('0011_email_verification');
    const u = await seedUser('a@example.com');
    expect((await issue6(u, 'login'))[0].status).toBe('issued');
    expect((await issue6(u, 'login'))[0].status).toBe('otp_pending');
    expect((await issue6(u, 'email_verify'))[0].status).toBe('issued');
    expect((await issue6(u, 'recovery'))[0].status).toBe('issued');

    // Cap: burn 5 recovery codes, the 6th is rate limited, other purposes are not.
    const v = await seedUser('v@example.com');
    for (let i = 0; i < 5; i++) {
      const [r] = await issue6(v, 'recovery');
      expect(r.status).toBe('issued');
      await q('UPDATE email_otp_codes SET used_at = now() WHERE id = $1', [r.otp_id]);
    }
    expect((await issue6(v, 'recovery'))[0].status).toBe('otp_rate_limited');
    expect((await issue6(v, 'email_verify'))[0].status).toBe('issued');

    await expect(issue6(v, 'nope')).rejects.toSatisfy((e: unknown) => pgErrorCode(e) === '23514');
  });

  it('a database built by drizzle-kit push from the new schema keeps its NULLs (no re-stamp)', async () => {
    db = await scratchDbAt('0010_reconcile_push_built_schema');
    await q('ALTER TABLE users ADD COLUMN email_verified_at timestamptz');
    await q(`ALTER TABLE email_otp_codes ADD COLUMN purpose text NOT NULL DEFAULT 'login'`);
    await seedUser('a@example.com');
    await db.migrateToLatest();
    expect(await q('SELECT email_verified_at FROM users')).toEqual([{ email_verified_at: null }]);
    await db.migrateToLatest();
  });
});

describe('0012 password_change OTP purpose (PWD-OTP-01)', () => {
  const issue6 = (userId: number, purpose: string) =>
    q(`SELECT * FROM otp_issue($1::integer, 'h'::text, 600, 5, 3600, $2::text)`, [userId, purpose]);

  it('widens the purpose CHECK in place: old rows keep their state, password_change is accepted, unknown purposes still are not', async () => {
    db = await scratchDbAt('0011_email_verification');
    const u = await seedUser('a@example.com');
    await issue6(u, 'recovery');
    await expect(issue6(u, 'password_change')).rejects.toSatisfy((e: unknown) => pgErrorCode(e) === '23514');

    await db.migrateToLatest();
    expect(await q('SELECT purpose FROM email_otp_codes')).toEqual([{ purpose: 'recovery' }]);
    expect((await issue6(u, 'password_change'))[0].status).toBe('issued');
    expect((await issue6(u, 'password_change'))[0].status).toBe('otp_pending');
    await expect(issue6(u, 'nope')).rejects.toSatisfy((e: unknown) => pgErrorCode(e) === '23514');
  });

  it('is idempotent: running the file again on a widened database changes nothing', async () => {
    db = await scratchDbAt('0011_email_verification');
    await db.migrateToLatest();
    const file = readFileSync(new URL('./migrations/0012_password_change_otp.sql', import.meta.url).pathname, 'utf8');
    await q(file);
    await q(file);
    const u = await seedUser('b@example.com');
    expect((await issue6(u, 'password_change'))[0].status).toBe('issued');
  });
});

describe('0013 users.tokens_valid_after (RI-01)', () => {
  it('adds a nullable column, leaves every existing row without an epoch, and keeps the data', async () => {
    db = await scratchDbAt('0012_password_change_otp');
    const a = await seedUser('a@example.com');
    await db.migrateToLatest();
    const rows = await q('SELECT id, email, tokens_valid_after FROM users');
    expect(rows).toEqual([{ id: a, email: 'a@example.com', tokens_valid_after: null }]);
    const cols = await q(
      `SELECT is_nullable, data_type FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'tokens_valid_after'`,
    );
    expect(cols).toEqual([{ is_nullable: 'YES', data_type: 'timestamp with time zone' }]);
  });

  it('is idempotent: the file can run again, and on a database that already has the column (drizzle-kit push)', async () => {
    db = await scratchDbAt('0012_password_change_otp');
    await q('ALTER TABLE users ADD COLUMN tokens_valid_after timestamptz');
    const u = await seedUser('b@example.com');
    await q('UPDATE users SET tokens_valid_after = $1 WHERE id = $2', ['2026-01-02T03:04:05Z', u]);
    await db.migrateToLatest();
    const file = readFileSync(new URL('./migrations/0013_tokens_valid_after.sql', import.meta.url).pathname, 'utf8');
    await q(file);
    const [row] = await q('SELECT tokens_valid_after FROM users WHERE id = $1', [u]);
    expect(row.tokens_valid_after.toISOString()).toBe('2026-01-02T03:04:05.000Z');
  });
});

describe('0014 trips.countries', () => {
  it('adds a NOT NULL text[] defaulting to empty: every existing trip keeps its data and reads []', async () => {
    db = await scratchDbAt('0013_tokens_valid_after');
    const u = await seedUser('a@example.com');
    await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Old trip')`, [u]);
    await db.migrateToLatest();
    expect(await q('SELECT name, countries FROM trips')).toEqual([{ name: 'Old trip', countries: [] }]);
    const cols = await q(
      `SELECT is_nullable, data_type, udt_name FROM information_schema.columns WHERE table_name = 'trips' AND column_name = 'countries'`,
    );
    expect(cols).toEqual([{ is_nullable: 'NO', data_type: 'ARRAY', udt_name: '_text' }]);
  });

  it('is idempotent: the file can run again, and on a database that already has the column (drizzle-kit push)', async () => {
    db = await scratchDbAt('0013_tokens_valid_after');
    await q(`ALTER TABLE trips ADD COLUMN countries text[] NOT NULL DEFAULT '{}'`);
    const u = await seedUser('b@example.com');
    await q(`INSERT INTO trips (user_id, name, countries) VALUES ($1, 'Spain', '{ES,PT}')`, [u]);
    await db.migrateToLatest();
    const file = readFileSync(new URL('./migrations/0014_trip_countries.sql', import.meta.url).pathname, 'utf8');
    await q(file);
    expect(await q('SELECT countries FROM trips')).toEqual([{ countries: ['ES', 'PT'] }]);
  });
});

describe('0015 app_events (APPEV-01)', () => {
  it('creates an empty table on a populated database and touches no existing data', async () => {
    db = await scratchDbAt('0014_trip_countries');
    const u = await seedUser('a@example.com');
    await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Old trip')`, [u]);
    await db.migrateToLatest();
    expect(await q('SELECT name FROM trips')).toEqual([{ name: 'Old trip' }]);
    expect(await q('SELECT count(*)::int AS n FROM app_events')).toEqual([{ n: 0 }]);
    const cols = await q(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'app_events' ORDER BY ordinal_position`,
    );
    expect(cols.map((c) => c.column_name)).toEqual(['id', 'created_at', 'event_type', 'actor']);
  });

  it('is idempotent: the file can run again, and on a database that already has the table (drizzle-kit push)', async () => {
    db = await scratchDbAt('0014_trip_countries');
    await db.migrateToLatest();
    await q(`INSERT INTO app_events (event_type, actor) VALUES ('trip_created', $1)`, ['b'.repeat(64)]);
    const file = readFileSync(new URL('./migrations/0015_app_events.sql', import.meta.url).pathname, 'utf8');
    await q(file);
    expect(await q('SELECT event_type FROM app_events')).toEqual([{ event_type: 'trip_created' }]);
  });
});

describe('0016 client_errors (CLIENTERR-01)', () => {
  it('creates an empty table on a populated database and touches no existing data', async () => {
    db = await scratchDbAt('0015_app_events');
    const u = await seedUser('a@example.com');
    await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Old trip')`, [u]);
    await q(`INSERT INTO app_events (event_type) VALUES ('trip_created')`);
    await db.migrateToLatest();
    expect(await q('SELECT name FROM trips')).toEqual([{ name: 'Old trip' }]);
    expect(await q('SELECT count(*)::int AS n FROM app_events')).toEqual([{ n: 1 }]);
    expect(await q('SELECT count(*)::int AS n FROM client_errors')).toEqual([{ n: 0 }]);
    const cols = await q(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'client_errors' ORDER BY ordinal_position`,
    );
    expect(cols.map((c) => c.column_name)).toEqual(['id', 'created_at', 'kind', 'message', 'stack', 'path']);
  });

  it('is idempotent: the file can run again, and on a database that already has the table (drizzle-kit push)', async () => {
    db = await scratchDbAt('0015_app_events');
    await db.migrateToLatest();
    await q(`INSERT INTO client_errors (kind, message, path) VALUES ('error', 'm', '/a')`);
    const file = readFileSync(new URL('./migrations/0016_client_errors.sql', import.meta.url).pathname, 'utf8');
    await q(file);
    expect(await q('SELECT path FROM client_errors')).toEqual([{ path: '/a' }]);
  });
});

describe('0017 account deletion marker (ACC-01)', () => {
  it('adds the marker columns to a populated users table without touching a row', async () => {
    db = await scratchDbAt('0016_client_errors');
    const u = await seedUser('a@example.com');
    await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Old trip')`, [u]);
    await db.migrateToLatest();
    expect(await q('SELECT email, deletion_state, deletion_requested_at, deletion_attempts FROM users')).toEqual([
      { email: 'a@example.com', deletion_state: null, deletion_requested_at: null, deletion_attempts: 0 },
    ]);
    expect(await q('SELECT name FROM trips')).toEqual([{ name: 'Old trip' }]);
  });

  it('the database refuses a marker outside deleting and erased', async () => {
    db = await scratchDbAt('0017_account_deletion');
    const u = await seedUser('a@example.com');
    await q(`UPDATE users SET deletion_state = 'deleting' WHERE id = $1`, [u]);
    await q(`UPDATE users SET deletion_state = 'erased' WHERE id = $1`, [u]);
    await expect(q(`UPDATE users SET deletion_state = 'scheduled' WHERE id = $1`, [u])).rejects.toThrow(/users_deletion_state_check/);
  });

  it('is idempotent: the file can run again, and on a database that already has the columns (drizzle-kit push)', async () => {
    db = await scratchDbAt('0016_client_errors');
    await db.migrateToLatest();
    const u = await seedUser('a@example.com');
    await q(`UPDATE users SET deletion_state = 'deleting', deletion_attempts = 3 WHERE id = $1`, [u]);
    const file = readFileSync(new URL('./migrations/0017_account_deletion.sql', import.meta.url).pathname, 'utf8');
    for (const statement of file.split('--> statement-breakpoint')) await q(statement);
    expect(await q('SELECT deletion_state, deletion_attempts FROM users')).toEqual([{ deletion_state: 'deleting', deletion_attempts: 3 }]);
  });
});

describe('0018 transits', () => {
  it('applies on a populated database: existing trips and stops are untouched, legs start empty', async () => {
    db = await scratchDbAt('0014_trip_countries');
    const u = await seedUser('t@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Old') RETURNING id`, [u]);
    await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Kyoto', 'JP'), ($1, 'Osaka', 'JP')`, [trip.id]);
    await db.migrateToLatest();
    expect(await q('SELECT city_name FROM destinations ORDER BY id')).toEqual([{ city_name: 'Kyoto' }, { city_name: 'Osaka' }]);
    expect(await q('SELECT count(*)::int AS n FROM transits')).toEqual([{ n: 0 }]);
  });

  it('enforces its rules and cascades from the stop', async () => {
    db = await scratchDbAt('0018_transits');
    const u = await seedUser('c@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'T') RETURNING id`, [u]);
    const [a] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'A', 'JP') RETURNING id`, [trip.id]);
    const [b] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'B', 'JP') RETURNING id`, [trip.id]);
    const insert = (mode: string, dep: string | null, arr: string | null) =>
      q(
        `INSERT INTO transits (trip_id, from_destination_id, to_destination_id, mode, depart_at, arrive_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [trip.id, a.id, b.id, mode, dep, arr],
      );
    await insert('train', '2026-03-01 09:00', '2026-03-01 11:00');
    await insert('ferry', null, '2026-03-01 11:00');
    await expect(insert('rocket', null, null)).rejects.toMatchObject({ code: '23514' });
    await expect(insert('bus', '2026-03-01 12:00', '2026-03-01 11:00')).rejects.toMatchObject({ code: '23514' });
    await q('DELETE FROM destinations WHERE id = $1', [b.id]);
    expect(await q('SELECT count(*)::int AS n FROM transits')).toEqual([{ n: 0 }]);
  });

  it('is idempotent: the file can run again on a database that already has the table (drizzle-kit push)', async () => {
    db = await scratchDbAt('0018_transits');
    const file = readFileSync(new URL('./migrations/0018_transits.sql', import.meta.url).pathname, 'utf8');
    await q(file);
    expect(await q('SELECT count(*)::int AS n FROM transits')).toEqual([{ n: 0 }]);
  });
});

describe('0019 trip budget', () => {
  it('adds the budget tables to a populated database without touching its trips', async () => {
    db = await scratchDbAt('0014_trip_countries');
    const u = await seedUser('a@example.com');
    await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Old trip')`, [u]);
    await db.migrateToLatest();
    expect(await q('SELECT name FROM trips')).toEqual([{ name: 'Old trip' }]);
    const tables = await q(
      `SELECT table_name FROM information_schema.tables WHERE table_name IN ('trip_budgets','trip_expenses','trip_fx_rates') ORDER BY 1`,
    );
    expect(tables.map((t) => t.table_name)).toEqual(['trip_budgets', 'trip_expenses', 'trip_fx_rates']);
    // No budget column leaks onto trips (every trip query and the public payload select it whole).
    expect(await q(`SELECT 1 FROM information_schema.columns WHERE table_name = 'trips' AND column_name = 'base_currency'`)).toEqual([]);
  });

  it('the database refuses bad money: negative, over the cap, bad currency, bad kind, zero rate', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    const u = await seedUser('b@example.com');
    const [{ id: trip }] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'T') RETURNING id`, [u]);
    const insert = (kind: string, amount: number, cur: string) =>
      q(
        `INSERT INTO trip_expenses (trip_id, kind, category, description, amount_minor, currency) VALUES ($1, $2, 'food', 'x', $3, $4)`,
        [trip, kind, amount, cur],
      );
    await expect(insert('actual', 1500, 'JPY')).resolves.toBeDefined();
    for (const [kind, amount, cur] of [['actual', -1, 'JPY'], ['actual', 1_000_000_000_001, 'JPY'], ['actual', 1, 'jpy'], ['actual', 1, 'JP'], ['guess', 1, 'JPY']] as [string, number, string][]) {
      await expect(insert(kind, amount, cur)).rejects.toMatchObject({ code: expect.stringMatching(/^(23514|22001)$/) });
    }
    await expect(
      q(`INSERT INTO trip_fx_rates (trip_id, currency, rate_e8, as_of) VALUES ($1, 'JPY', 0, '2026-03-01')`, [trip]),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('is idempotent: the file can run again over existing data', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    const u = await seedUser('c@example.com');
    const [{ id: trip }] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'T') RETURNING id`, [u]);
    await q(`INSERT INTO trip_budgets (trip_id, base_currency) VALUES ($1, 'EUR')`, [trip]);
    const file = readFileSync(new URL('./migrations/0019_trip_budget.sql', import.meta.url).pathname, 'utf8');
    await q(file);
    expect(await q('SELECT base_currency FROM trip_budgets')).toEqual([{ base_currency: 'EUR' }]);
  });
});

describe('0020 trip_collaborators (COLLAB-01)', () => {
  async function setup() {
    db = await scratchDbAt('0014_trip_countries');
    const owner = await seedUser('owner@example.com');
    const guest = await seedUser('guest@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Trip') RETURNING id`, [owner]);
    await db.migrateToLatest();
    return { owner, guest, trip: trip.id as number };
  }

  it('is additive: existing trips are untouched and the table starts empty', async () => {
    await setup();
    expect(await q('SELECT name FROM trips')).toEqual([{ name: 'Trip' }]);
    expect(await q('SELECT count(*)::int AS n FROM trip_collaborators')).toEqual([{ n: 0 }]);
  });

  it('defaults to a pending row and accepts the two roles', async () => {
    const { owner, guest, trip } = await setup();
    const [row] = await q(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by) VALUES ($1, $2, 'viewer', $3)
       RETURNING status, accepted_at`,
      [trip, guest, owner],
    );
    expect(row).toEqual({ status: 'pending', accepted_at: null });
    await q(`UPDATE trip_collaborators SET role = 'editor'`);
  });

  it('refuses an unknown role, an unknown status and a second row for the same pair', async () => {
    const { owner, guest, trip } = await setup();
    const insert = (role: string, status = 'pending') =>
      q(
        `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status) VALUES ($1, $2, $3, $4, $5)`,
        [trip, guest, role, owner, status],
      );
    await expect(insert('owner')).rejects.toSatisfy((e) => pgErrorCode(e) === '23514');
    await expect(insert('viewer', 'declined')).rejects.toSatisfy((e) => pgErrorCode(e) === '23514');
    await insert('viewer');
    await expect(insert('editor')).rejects.toSatisfy((e) => pgErrorCode(e) === '23505');
  });

  it('rows go with the trip and with either user', async () => {
    const { owner, guest, trip } = await setup();
    const third = await seedUser('third@example.com');
    await q(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status) VALUES ($1, $2, 'viewer', $3, 'accepted')`,
      [trip, guest, owner],
    );
    await q(`DELETE FROM users WHERE id = $1`, [third]);
    expect(await q('SELECT count(*)::int AS n FROM trip_collaborators')).toEqual([{ n: 1 }]);
    await q(`DELETE FROM users WHERE id = $1`, [guest]);
    expect(await q('SELECT count(*)::int AS n FROM trip_collaborators')).toEqual([{ n: 0 }]);
    await q(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by) VALUES ($1, $2, 'editor', $2)`,
      [trip, owner],
    );
    await q(`DELETE FROM trips WHERE id = $1`, [trip]);
    expect(await q('SELECT count(*)::int AS n FROM trip_collaborators')).toEqual([{ n: 0 }]);
  });

  it('is idempotent: the file can run again, and on a database that already has the table (drizzle-kit push)', async () => {
    const { owner, guest, trip } = await setup();
    await q(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by) VALUES ($1, $2, 'viewer', $3)`,
      [trip, guest, owner],
    );
    const file = readFileSync(new URL('./migrations/0020_trip_collaborators.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q('SELECT role FROM trip_collaborators')).toEqual([{ role: 'viewer' }]);
  });
});

describe('0021 trip_calendar_feeds (EXPORT-02)', () => {
  const TOKEN_A = 'A'.repeat(43);
  const TOKEN_LONG = 'B'.repeat(44);

  async function setup() {
    db = await scratchDbAt('0020_trip_collaborators');
    const owner = await seedUser('owner@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Trip') RETURNING id`, [owner]);
    await db.migrateToLatest();
    return { owner, trip: trip.id as number };
  }

  it('journal: `when` is greater than the newest migration the server already applied (drizzle skips lower ones) and strictly increasing', () => {
    const journal = JSON.parse(
      readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url).pathname, 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const whens = journal.entries.map((e) => e.when);
    for (let i = 1; i < whens.length; i++) expect(whens[i]!).toBeGreaterThan(whens[i - 1]!);
    const mine = journal.entries.find((e) => e.tag === '0021_trip_calendar_feeds');
    expect(mine!.when).toBeGreaterThan(1791219600000);
  });

  it('is additive: existing trips are untouched and no feed exists until the owner turns it on', async () => {
    await setup();
    expect(await q('SELECT name FROM trips')).toEqual([{ name: 'Trip' }]);
    expect(await q('SELECT count(*)::int AS n FROM trip_calendar_feeds')).toEqual([{ n: 0 }]);
  });

  it('keeps the credential out of trips: the trips table gained no column', async () => {
    await setup();
    const cols = await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'trips'`);
    expect(cols.map((c) => c.column_name).join(',')).not.toMatch(/token|calendar/);
  });

  it('accepts a 256-bit URL-safe token, refuses any other shape and a token shared by two trips', async () => {
    const { owner, trip } = await setup();
    const [other] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Other') RETURNING id`, [owner]);
    await q(`INSERT INTO trip_calendar_feeds (trip_id, token) VALUES ($1, $2)`, [trip, TOKEN_A]);
    await expect(q(`INSERT INTO trip_calendar_feeds (trip_id, token) VALUES ($1, $2)`, [other.id, TOKEN_A])).rejects.toSatisfy(
      (e) => pgErrorCode(e) === '23505',
    );
    for (const bad of ['short', TOKEN_LONG, 'A'.repeat(42) + '/', 'A'.repeat(42) + '.']) {
      await expect(q(`INSERT INTO trip_calendar_feeds (trip_id, token) VALUES ($1, $2)`, [other.id, bad])).rejects.toSatisfy(
        (e) => pgErrorCode(e) === '23514',
      );
    }
  });

  it('one feed per trip, and it goes with the trip', async () => {
    const { trip } = await setup();
    await q(`INSERT INTO trip_calendar_feeds (trip_id, token) VALUES ($1, $2)`, [trip, TOKEN_A]);
    await expect(q(`INSERT INTO trip_calendar_feeds (trip_id, token) VALUES ($1, $2)`, [trip, 'C'.repeat(43)])).rejects.toSatisfy(
      (e) => pgErrorCode(e) === '23505',
    );
    await q(`DELETE FROM trips WHERE id = $1`, [trip]);
    expect(await q('SELECT count(*)::int AS n FROM trip_calendar_feeds')).toEqual([{ n: 0 }]);
  });

  it('is idempotent: the file can run again, and on a database that already has the table (drizzle-kit push)', async () => {
    const { trip } = await setup();
    await q(`INSERT INTO trip_calendar_feeds (trip_id, token) VALUES ($1, $2)`, [trip, TOKEN_A]);
    const file = readFileSync(new URL('./migrations/0021_trip_calendar_feeds.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q('SELECT token FROM trip_calendar_feeds')).toEqual([{ token: TOKEN_A }]);
  });
});

describe('0025 invitation expiry (COLLAB-02)', () => {
  async function setup() {
    db = await scratchDbAt('0023_pending_recovery');
    const owner = await seedUser('owner@example.com');
    const guest = await seedUser('guest@example.com');
    const member = await seedUser('member@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Trip') RETURNING id`, [owner]);
    await q(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status, created_at)
       VALUES ($1, $2, 'viewer', $3, 'pending', now() - interval '20 days')`,
      [trip.id, guest, owner],
    );
    await q(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status, accepted_at)
       VALUES ($1, $2, 'editor', $3, 'accepted', now())`,
      [trip.id, member, owner],
    );
    await db.migrateToLatest();
    return { owner, guest, member, trip: trip.id as number };
  }

  it('gives a pending row the default lifetime counted from its creation and leaves members without one', async () => {
    await setup();
    const rows = await q(
      `SELECT status, expires_at IS NULL AS no_expiry, expires_at = created_at + interval '14 days' AS from_creation, expires_at < now() AS expired
         FROM trip_collaborators ORDER BY id`,
    );
    expect(rows).toEqual([
      { status: 'pending', no_expiry: false, from_creation: true, expired: true },
      { status: 'accepted', no_expiry: true, from_creation: null, expired: null },
    ]);
  });

  it('is idempotent: the file can run again and does not change an expiry that was already set or renewed', async () => {
    await setup();
    await q(`UPDATE trip_collaborators SET expires_at = now() + interval '3 days' WHERE status = 'pending'`);
    const before = await q(`SELECT expires_at FROM trip_collaborators WHERE status = 'pending'`);
    const file = readFileSync(new URL('./migrations/0025_invitation_expiry.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q(`SELECT expires_at FROM trip_collaborators WHERE status = 'pending'`)).toEqual(before);
  });

  it('journal: `when` is strictly greater than the previous entry', () => {
    const journal = JSON.parse(
      readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url).pathname, 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === '0025_invitation_expiry');
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i]!.when).toBeGreaterThan(journal.entries[i - 1]!.when);
  });
});

describe('0026 invitation blocks (COLLAB-02)', () => {
  async function setup() {
    db = await scratchDbAt('0025_invitation_expiry');
    const a = await seedUser('a@example.com');
    const b = await seedUser('b@example.com');
    await db.migrateToLatest();
    return { a, b };
  }

  it('is additive: existing users get block_all_invitations = false and no block exists', async () => {
    await setup();
    expect(await q('SELECT block_all_invitations FROM users ORDER BY id')).toEqual([{ block_all_invitations: false }, { block_all_invitations: false }]);
    expect(await q('SELECT count(*)::int AS n FROM invitation_blocks')).toEqual([{ n: 0 }]);
  });

  it('one block per pair, never on yourself, and it goes with either account', async () => {
    const { a, b } = await setup();
    await q(`INSERT INTO invitation_blocks (user_id, blocked_user_id) VALUES ($1, $2)`, [a, b]);
    await expect(q(`INSERT INTO invitation_blocks (user_id, blocked_user_id) VALUES ($1, $2)`, [a, b])).rejects.toSatisfy((e) => pgErrorCode(e) === '23505');
    await expect(q(`INSERT INTO invitation_blocks (user_id, blocked_user_id) VALUES ($1, $1)`, [a])).rejects.toSatisfy((e) => pgErrorCode(e) === '23514');
    await q(`INSERT INTO invitation_blocks (user_id, blocked_user_id) VALUES ($1, $2)`, [b, a]); // the other direction is a different block
    await q(`DELETE FROM users WHERE id = $1`, [b]);
    expect(await q('SELECT count(*)::int AS n FROM invitation_blocks')).toEqual([{ n: 0 }]);
  });

  it('is idempotent: the file can run again and keeps the data', async () => {
    const { a, b } = await setup();
    await q(`INSERT INTO invitation_blocks (user_id, blocked_user_id) VALUES ($1, $2)`, [a, b]);
    await q(`UPDATE users SET block_all_invitations = true WHERE id = $1`, [a]);
    const file = readFileSync(new URL('./migrations/0026_invitation_blocks.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q('SELECT count(*)::int AS n FROM invitation_blocks')).toEqual([{ n: 1 }]);
    expect(await q('SELECT block_all_invitations FROM users WHERE id = $1', [a])).toEqual([{ block_all_invitations: true }]);
  });

  it('journal: `when` is strictly greater than the previous entry', () => {
    const journal = JSON.parse(
      readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url).pathname, 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === '0026_invitation_blocks');
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i]!.when).toBeGreaterThan(journal.entries[i - 1]!.when);
  });
});

describe('0027 trip transfers (COLLAB-02)', () => {
  async function setup() {
    db = await scratchDbAt('0026_invitation_blocks');
    const a = await seedUser('a@example.com');
    const b = await seedUser('b@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Trip') RETURNING id`, [a]);
    await db.migrateToLatest();
    return { a, b, trip: trip.id as number };
  }

  it('is additive: existing trips are untouched and no offer exists', async () => {
    await setup();
    expect(await q('SELECT name FROM trips')).toEqual([{ name: 'Trip' }]);
    expect(await q('SELECT count(*)::int AS n FROM trip_transfers')).toEqual([{ n: 0 }]);
  });

  it('one offer per trip, never to yourself, and it goes with the trip or either account', async () => {
    const { a, b, trip } = await setup();
    await q(`INSERT INTO trip_transfers (trip_id, from_user_id, to_user_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, [trip, a, b]);
    await expect(
      q(`INSERT INTO trip_transfers (trip_id, from_user_id, to_user_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, [trip, a, b]),
    ).rejects.toSatisfy((e) => pgErrorCode(e) === '23505');
    await q(`DELETE FROM trip_transfers`);
    await expect(
      q(`INSERT INTO trip_transfers (trip_id, from_user_id, to_user_id, expires_at) VALUES ($1, $2, $2, now() + interval '1 day')`, [trip, a]),
    ).rejects.toSatisfy((e) => pgErrorCode(e) === '23514');
    await q(`INSERT INTO trip_transfers (trip_id, from_user_id, to_user_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, [trip, a, b]);
    await q(`DELETE FROM users WHERE id = $1`, [b]);
    expect(await q('SELECT count(*)::int AS n FROM trip_transfers')).toEqual([{ n: 0 }]);
  });

  it('is idempotent: the file can run again and keeps an open offer', async () => {
    const { a, b, trip } = await setup();
    await q(`INSERT INTO trip_transfers (trip_id, from_user_id, to_user_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, [trip, a, b]);
    const file = readFileSync(new URL('./migrations/0027_trip_transfers.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q('SELECT count(*)::int AS n FROM trip_transfers')).toEqual([{ n: 1 }]);
  });

  it('journal: `when` is strictly greater than the previous entry', () => {
    const journal = JSON.parse(
      readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url).pathname, 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === '0027_trip_transfers');
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i]!.when).toBeGreaterThan(journal.entries[i - 1]!.when);
  });
});

describe('0028 row versions (COLLAB-02)', () => {
  async function setup() {
    db = await scratchDbAt('0027_trip_transfers');
    const owner = await seedUser('owner@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Trip') RETURNING id`, [owner]);
    const [dest] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Kyoto', 'Japan') RETURNING id`, [trip.id]);
    const [dest2] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Osaka', 'Japan') RETURNING id`, [trip.id]);
    await q(`INSERT INTO hotels (destination_id, name) VALUES ($1, 'Inn')`, [dest.id]);
    const [day] = await q(`INSERT INTO days (destination_id, date) VALUES ($1, '2026-03-01') RETURNING id`, [dest.id]);
    await q(`INSERT INTO activities (day_id, name) VALUES ($1, 'Temple')`, [day.id]);
    await q(`INSERT INTO transits (trip_id, from_destination_id, to_destination_id, mode) VALUES ($1, $2, $3, 'train')`, [trip.id, dest.id, dest2.id]);
    await db.migrateToLatest();
    return { trip: trip.id as number };
  }

  it('gives every existing row of the five tables version 1 and changes nothing else', async () => {
    await setup();
    for (const table of ['destinations', 'hotels', 'days', 'activities', 'transits']) {
      const rows = await q(`SELECT version FROM ${table}`);
      expect(rows.length, table).toBeGreaterThan(0);
      expect(new Set(rows.map((r) => r.version)), table).toEqual(new Set([1]));
    }
    expect(await q('SELECT name FROM activities')).toEqual([{ name: 'Temple' }]);
  });

  it('new rows start at 1 and the column refuses NULL', async () => {
    const { trip } = await setup();
    const [dest] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Nara', 'Japan') RETURNING version`, [trip]);
    expect(dest.version).toBe(1);
    await expect(q(`UPDATE destinations SET version = NULL`)).rejects.toSatisfy((e) => pgErrorCode(e) === '23502');
  });

  it('is idempotent: the file can run again and keeps a bumped version', async () => {
    await setup();
    await q(`UPDATE activities SET version = 5`);
    const file = readFileSync(new URL('./migrations/0028_row_versions.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q('SELECT version FROM activities')).toEqual([{ version: 5 }]);
  });

  it('journal: `when` is strictly greater than the previous entry', () => {
    const journal = JSON.parse(
      readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url).pathname, 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === '0028_row_versions');
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i]!.when).toBeGreaterThan(journal.entries[i - 1]!.when);
  });
});

describe('0029 collaborator notifications (COLLAB-02)', () => {
  async function setup() {
    db = await scratchDbAt('0028_row_versions');
    const owner = await seedUser('owner@example.com');
    const guest = await seedUser('guest@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Trip') RETURNING id`, [owner]);
    await q(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status, expires_at) VALUES ($1, $2, 'viewer', $3, 'pending', now() + interval '1 day')`,
      [trip.id, guest, owner],
    );
    await db.migrateToLatest();
    return { owner, guest };
  }

  it('is additive: e-mails default to on, and no invitation counts as already mailed', async () => {
    await setup();
    expect(await q('SELECT collab_emails FROM users ORDER BY id')).toEqual([{ collab_emails: true }, { collab_emails: true }]);
    expect(await q('SELECT invite_notified_at, accepted_notified_at FROM trip_collaborators')).toEqual([{ invite_notified_at: null, accepted_notified_at: null }]);
  });

  it('is idempotent: the file can run again and keeps a switch and a stamp', async () => {
    const { guest } = await setup();
    await q(`UPDATE users SET collab_emails = false WHERE id = $1`, [guest]);
    await q(`UPDATE trip_collaborators SET invite_notified_at = now()`);
    const file = readFileSync(new URL('./migrations/0029_collab_notifications.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q('SELECT collab_emails FROM users WHERE id = $1', [guest])).toEqual([{ collab_emails: false }]);
    expect(await q('SELECT invite_notified_at IS NOT NULL AS stamped FROM trip_collaborators')).toEqual([{ stamped: true }]);
  });

  it('journal: `when` is strictly greater than the previous entry', () => {
    const journal = JSON.parse(
      readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url).pathname, 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === '0029_collab_notifications');
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i]!.when).toBeGreaterThan(journal.entries[i - 1]!.when);
  });
});

describe('0030 budget and transit link (BUDGET-01)', () => {
  async function setup() {
    db = await scratchDbAt('0029_collab_notifications');
    const owner = await seedUser('owner@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Trip') RETURNING id`, [owner]);
    const [dest] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Kyoto', 'Japan') RETURNING id`, [trip.id]);
    const [dest2] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Osaka', 'Japan') RETURNING id`, [trip.id]);
    const [leg] = await q(
      `INSERT INTO transits (trip_id, from_destination_id, to_destination_id, mode) VALUES ($1, $2, $3, 'train') RETURNING id`,
      [trip.id, dest.id, dest2.id],
    );
    await q(
      `INSERT INTO trip_expenses (trip_id, kind, category, description, amount_minor, currency) VALUES ($1, 'planned', 'transport', 'Ticket', 1500, 'JPY')`,
      [trip.id],
    );
    await db.migrateToLatest();
    return { trip: trip.id as number, leg: leg.id as number };
  }

  it('is additive: existing legs have no price and existing expenses no leg', async () => {
    await setup();
    expect(await q('SELECT price_minor, price_currency FROM transits')).toEqual([{ price_minor: null, price_currency: null }]);
    expect(await q('SELECT transit_id, description FROM trip_expenses')).toEqual([{ transit_id: null, description: 'Ticket' }]);
  });

  it('the price is both amount and currency, within the expense limits', async () => {
    const { leg } = await setup();
    await q(`UPDATE transits SET price_minor = 1450000, price_currency = 'JPY' WHERE id = $1`, [leg]);
    for (const set of [
      `price_minor = 5, price_currency = NULL`,
      `price_minor = NULL, price_currency = 'JPY'`,
      `price_minor = -1, price_currency = 'JPY'`,
      `price_minor = 1000000000001, price_currency = 'JPY'`,
      `price_minor = 5, price_currency = 'jp'`,
    ]) {
      await expect(q(`UPDATE transits SET ${set} WHERE id = $1`, [leg]), set).rejects.toSatisfy((e) => pgErrorCode(e) === '23514');
    }
  });

  it('deleting the leg keeps the expense and clears the link', async () => {
    const { leg } = await setup();
    await q(`UPDATE trip_expenses SET transit_id = $1`, [leg]);
    await q(`DELETE FROM transits WHERE id = $1`, [leg]);
    expect(await q('SELECT transit_id, description FROM trip_expenses')).toEqual([{ transit_id: null, description: 'Ticket' }]);
  });

  it('is idempotent: the file can run again and keeps a price and a link', async () => {
    const { leg } = await setup();
    await q(`UPDATE transits SET price_minor = 900, price_currency = 'EUR' WHERE id = $1`, [leg]);
    await q(`UPDATE trip_expenses SET transit_id = $1`, [leg]);
    const file = readFileSync(new URL('./migrations/0030_budget_transit_link.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q('SELECT price_minor::int AS p, price_currency FROM transits')).toEqual([{ p: 900, price_currency: 'EUR' }]);
    expect(await q('SELECT transit_id FROM trip_expenses')).toEqual([{ transit_id: leg }]);
  });

  it('journal: `when` is strictly greater than the previous entry', () => {
    const journal = JSON.parse(
      readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url).pathname, 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === '0030_budget_transit_link');
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i]!.when).toBeGreaterThan(journal.entries[i - 1]!.when);
  });
});

describe('0031 idempotency keys (WP-11)', () => {
  it('is additive: a populated 0030 database keeps every row and gains an empty table', async () => {
    db = await scratchDbAt('0030_budget_transit_link');
    const owner = await seedUser('owner@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Trip') RETURNING id`, [owner]);
    await q(
      `INSERT INTO trip_expenses (trip_id, kind, category, description, amount_minor, currency) VALUES ($1, 'planned', 'food', 'Ramen', 1500, 'JPY')`,
      [trip.id],
    );
    await db.migrateToLatest();
    expect(await q('SELECT description FROM trip_expenses')).toEqual([{ description: 'Ramen' }]);
    expect(await q('SELECT count(*)::int AS n FROM idempotency_keys')).toEqual([{ n: 0 }]);
  });

  it('is idempotent: the file can run again and keeps the stored keys', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    const owner = await seedUser('owner@example.com');
    await q(`INSERT INTO idempotency_keys (user_id, key, request_hash, status, response) VALUES ($1, 'key-00000001', $2, 201, '{"success":true}')`, [owner, 'a'.repeat(64)]);
    const file = readFileSync(new URL('./migrations/0031_idempotency_keys.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q('SELECT key, status FROM idempotency_keys')).toEqual([{ key: 'key-00000001', status: 201 }]);
  });

  it('journal: `when` is strictly greater than the previous entry', () => {
    const journal = JSON.parse(
      readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url).pathname, 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === '0031_idempotency_keys');
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i]!.when).toBeGreaterThan(journal.entries[i - 1]!.when);
  });
});

describe('0032 activity authors (WP-16)', () => {
  async function aPlace(owner: number) {
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Trip') RETURNING id`, [owner]);
    const [dest] = await q(`INSERT INTO destinations (trip_id, city_name, country, order_index) VALUES ($1, 'Kyoto', 'JP', 0) RETURNING id`, [trip.id]);
    const [day] = await q(`INSERT INTO days (destination_id, date, order_index) VALUES ($1, '2026-03-01', 0) RETURNING id`, [dest.id]);
    const [a] = await q(`INSERT INTO activities (day_id, name, order_index) VALUES ($1, 'Temple', 0) RETURNING id`, [day.id]);
    return { day: day.id as number, place: a.id as number };
  }

  it('is additive: a populated 0031 database keeps every row and gains an empty table', async () => {
    db = await scratchDbAt('0031_idempotency_keys');
    const owner = await seedUser('owner@example.com');
    await aPlace(owner);
    await db.migrateToLatest();
    expect(await q('SELECT name FROM activities')).toEqual([{ name: 'Temple' }]);
    expect(await q('SELECT count(*)::int AS n FROM activity_authors')).toEqual([{ n: 0 }]);
  });

  it('cascades: deleting a place, or the person, removes the author row', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    const owner = await seedUser('owner@example.com');
    const { day, place } = await aPlace(owner);
    await q(`INSERT INTO activity_authors (activity_id, user_id) VALUES ($1, $2)`, [place, owner]);
    await q('DELETE FROM activities WHERE id = $1', [place]);
    expect(await q('SELECT count(*)::int AS n FROM activity_authors')).toEqual([{ n: 0 }]);
    const [b] = await q(`INSERT INTO activities (day_id, name, order_index) VALUES ($1, 'Market', 1) RETURNING id`, [day]);
    await q(`INSERT INTO activity_authors (activity_id, user_id) VALUES ($1, $2)`, [b.id, owner]);
    await q('DELETE FROM users WHERE id = $1', [owner]);
    expect(await q('SELECT count(*)::int AS n FROM activity_authors')).toEqual([{ n: 0 }]);
  });

  it('is idempotent: the file can run again and keeps the rows', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    const owner = await seedUser('owner@example.com');
    const { place } = await aPlace(owner);
    await q(`INSERT INTO activity_authors (activity_id, user_id) VALUES ($1, $2)`, [place, owner]);
    const file = readFileSync(new URL('./migrations/0032_activity_authors.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q('SELECT activity_id FROM activity_authors')).toEqual([{ activity_id: place }]);
  });

  it('journal: `when` is strictly greater than the previous entry', () => {
    const journal = JSON.parse(
      readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url).pathname, 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const i = journal.entries.findIndex((e) => e.tag === '0032_activity_authors');
    expect(i).toBeGreaterThan(0);
    expect(journal.entries[i]!.when).toBeGreaterThan(journal.entries[i - 1]!.when);
  });
});

describe('0033 trip covers (cover image)', () => {
  const bytes = (n: number) => Buffer.alloc(n, 1);
  async function aTrip(owner: number) {
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Trip') RETURNING id`, [owner]);
    return trip.id as number;
  }

  it('is additive: a populated 0032 database keeps every trip, with no cover, and gains an empty table', async () => {
    db = await scratchDbAt('0032_activity_authors');
    const owner = await seedUser('owner@example.com');
    await q(`INSERT INTO trips (user_id, name, cover_image_url) VALUES ($1, 'Old trip', 'https://upload.wikimedia.org/a.jpg')`, [owner]);
    await db.migrateToLatest();
    expect(await q('SELECT name, cover_image_url, cover_version FROM trips')).toEqual([
      { name: 'Old trip', cover_image_url: 'https://upload.wikimedia.org/a.jpg', cover_version: null },
    ]);
    expect(await q('SELECT count(*)::int AS n FROM trip_covers')).toEqual([{ n: 0 }]);
  });

  it('the database itself refuses a bad cover: wrong type, empty, over 128 KiB, bad version, absurd size', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    const trip = await aTrip(await seedUser('owner@example.com'));
    const insert = (type: string, data: Buffer, version = 'a'.repeat(16), w = 640) =>
      q(`INSERT INTO trip_covers (trip_id, content_type, data, width, height, version) VALUES ($1, $2, $3, $4, 360, $5)`, [trip, type, data, w, version]);
    await expect(insert('image/svg+xml', bytes(100))).rejects.toMatchObject({ code: '23514' });
    await expect(insert('image/webp', bytes(0))).rejects.toMatchObject({ code: '23514' });
    await expect(insert('image/webp', bytes(131073))).rejects.toMatchObject({ code: '23514' });
    await expect(insert('image/webp', bytes(100), 'XYZ')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('image/webp', bytes(100), 'a'.repeat(16), 9000)).rejects.toMatchObject({ code: '23514' });
    await insert('image/webp', bytes(131072));
    expect(await q('SELECT count(*)::int AS n FROM trip_covers')).toEqual([{ n: 1 }]);
  });

  it('is one row per trip and goes with the trip', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    const trip = await aTrip(await seedUser('owner@example.com'));
    const insert = () =>
      q(`INSERT INTO trip_covers (trip_id, content_type, data, width, height, version) VALUES ($1, 'image/jpeg', $2, 640, 360, $3)`, [trip, bytes(10), 'c'.repeat(16)]);
    await insert();
    await expect(insert()).rejects.toMatchObject({ code: '23505' });
    await q('DELETE FROM trips WHERE id = $1', [trip]);
    expect(await q('SELECT count(*)::int AS n FROM trip_covers')).toEqual([{ n: 0 }]);
  });

  it('is idempotent: the file can run again and keeps the rows', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    const trip = await aTrip(await seedUser('owner@example.com'));
    await q(`INSERT INTO trip_covers (trip_id, content_type, data, width, height, version) VALUES ($1, 'image/jpeg', $2, 640, 360, $3)`, [trip, bytes(10), 'c'.repeat(16)]);
    await q(`UPDATE trips SET cover_version = $1 WHERE id = $2`, ['c'.repeat(16), trip]);
    const file = readFileSync(new URL('./migrations/0033_trip_covers.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q('SELECT trip_id FROM trip_covers')).toEqual([{ trip_id: trip }]);
    expect(await q('SELECT cover_version FROM trips')).toEqual([{ cover_version: 'c'.repeat(16) }]);
  });
});

describe('0035 otp_failures (AU-02)', () => {
  it('creates an empty table on a populated database, and the CHECKs refuse bad rows', async () => {
    db = await scratchDbAt('0034_pending_email_invitations');
    await seedUser('a@example.com');
    await db.migrateToLatest();
    expect(await q('SELECT count(*)::int AS n FROM otp_failures')).toEqual([{ n: 0 }]);
    await expect(q(`INSERT INTO otp_failures (subject, purpose) VALUES ('u:1', 'nope')`)).rejects.toMatchObject({ code: '23514' });
    await expect(q(`INSERT INTO otp_failures (subject, purpose) VALUES ('', 'login')`)).rejects.toMatchObject({ code: '23514' });
    await expect(q(`INSERT INTO otp_failures (subject, purpose, failures) VALUES ('u:1', 'login', -1)`)).rejects.toMatchObject({ code: '23514' });
    await q(`INSERT INTO otp_failures (subject, purpose) VALUES ('u:1', 'login')`);
    await expect(q(`INSERT INTO otp_failures (subject, purpose) VALUES ('u:1', 'login')`)).rejects.toMatchObject({ code: '23505' });
  });

  it('is idempotent: the file can run again and keeps the rows', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    await q(`INSERT INTO otp_failures (subject, purpose, failures) VALUES ('u:7', 'recovery', 3)`);
    const file = readFileSync(new URL('./migrations/0035_otp_failures.sql', import.meta.url).pathname, 'utf8');
    await q(file.replaceAll('--> statement-breakpoint', ''));
    expect(await q('SELECT failures FROM otp_failures')).toEqual([{ failures: 3 }]);
  });
});

describe('0036 text and URL length CHECKs (SV-03 / BE-02)', () => {
  const names = [
    'activities_maps_url_length_check',
    'activities_notes_length_check',
    'hotels_url_length_check',
    'trips_cover_image_url_length_check',
    'trips_description_length_check',
    'users_avatar_url_length_check',
  ];
  const state = async () =>
    Object.fromEntries(
      (await q(`SELECT conname, convalidated FROM pg_constraint WHERE conname = ANY($1)`, [names])).map(
        (r: { conname: string; convalidated: boolean }) => [r.conname, r.convalidated],
      ),
    );

  it('validates every constraint on a database with no long values, and rejects longer writes', async () => {
    db = await scratchDbAt('0035_otp_failures');
    const u = await seedUser('a@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name, description) VALUES ($1, 't', $2) RETURNING id`, [u, 'x'.repeat(5000)]);

    await db.migrateToLatest();

    expect(await state()).toEqual(Object.fromEntries(names.map((n) => [n, true])));
    await expect(q(`UPDATE trips SET description = $1 WHERE id = $2`, [`${'x'.repeat(5000)}y`, trip.id])).rejects.toMatchObject({
      code: '23514',
      constraint: 'trips_description_length_check',
    });
    await expect(q(`UPDATE users SET avatar_url = $1 WHERE id = $2`, [`https://e.x/${'a'.repeat(2048)}`, u])).rejects.toMatchObject({
      code: '23514',
    });
    // Code points, not bytes: 5000 multi-byte characters fit.
    await q(`UPDATE trips SET description = $1 WHERE id = $2`, ['日'.repeat(5000), trip.id]);
  });

  it('keeps a stored long value, leaves only that constraint NOT VALID, and still checks new writes', async () => {
    db = await scratchDbAt('0035_otp_failures');
    const u = await seedUser('b@example.com');
    const long = 'n'.repeat(9000);
    await q(`INSERT INTO trips (user_id, name, description) VALUES ($1, 't', $2)`, [u, long]);

    await db.migrateToLatest();

    const s = await state();
    expect(s['trips_description_length_check']).toBe(false);
    expect(Object.entries(s).filter(([n]) => n !== 'trips_description_length_check').every(([, v]) => v === true)).toBe(true);
    expect(await q(`SELECT char_length(description)::int AS n FROM trips`)).toEqual([{ n: 9000 }]);
    await expect(q(`INSERT INTO trips (user_id, name, description) VALUES ($1, 't2', $2)`, [u, long])).rejects.toMatchObject({
      code: '23514',
    });
  });

  it('is idempotent', async () => {
    db = await scratchDbAt('0035_otp_failures');
    await db.migrateToLatest();
    const sql = readFileSync(new URL('./migrations/0036_text_length_checks.sql', import.meta.url).pathname, 'utf8');
    await db.pool.query(sql);
    expect(Object.keys(await state())).toHaveLength(names.length);
  });
});

describe('0039 place bank', () => {
  it('applies on a database with trips, keeps them, enforces its CHECKs and goes with its trip; running it again is a no-op', async () => {
    db = await scratchDbAt('0038_agent_runs');
    const u = await seedUser('bank@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Kyoto') RETURNING id`, [u]);

    await db.migrateToLatest();

    expect(await q('SELECT count(*)::int AS n FROM trips')).toEqual([{ n: 1 }]);
    await q(`INSERT INTO bank_places (trip_id, name, lat, lng) VALUES ($1, 'Gion', 35.0037, 135.7788)`, [trip.id]);
    await expect(q(`INSERT INTO bank_places (trip_id, name, lat) VALUES ($1, 'x', 91)`, [trip.id])).rejects.toMatchObject({ code: '23514' });
    await expect(q(`INSERT INTO bank_places (trip_id, name, notes) VALUES ($1, 'x', $2)`, [trip.id, 'n'.repeat(5001)])).rejects.toMatchObject({
      code: '23514',
      constraint: 'bank_places_notes_length_check',
    });
    await expect(q(`INSERT INTO bank_places (trip_id, name) VALUES (999999, 'x')`)).rejects.toMatchObject({ code: '23503' });

    const sql = readFileSync(new URL('./migrations/0039_place_bank.sql', import.meta.url).pathname, 'utf8');
    await db.pool.query(sql);
    await q(`DELETE FROM trips WHERE id = $1`, [trip.id]);
    expect(await q('SELECT count(*)::int AS n FROM bank_places')).toEqual([{ n: 0 }]);
  });
});

describe('0040 invitations (e-mail stamp and invite links)', () => {
  it('applies on a populated database, enforces its CHECKs, goes with the trip and the maker; running it again is a no-op', async () => {
    db = await scratchDbAt('0039_place_bank');
    const u = await seedUser('links@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Lisboa') RETURNING id`, [u]);
    await q(
      `INSERT INTO pending_email_invitations (trip_id, invited_by, email, role, expires_at) VALUES ($1, $2, 'friend@example.com', 'viewer', now() + interval '14 days')`,
      [trip.id, u],
    );

    await db.migrateToLatest();

    expect(await q('SELECT notified_at FROM pending_email_invitations')).toEqual([{ notified_at: null }]);
    const hash = 'a'.repeat(64);
    const insert = (over: string, params: unknown[]) =>
      q(`INSERT INTO trip_invite_links (trip_id, created_by, token_hash, role, max_uses, uses, expires_at) VALUES ${over}`, params);
    await insert(`($1, $2, $3, 'editor', 1, 0, now() + interval '14 days')`, [trip.id, u, hash]);
    // The same hash twice, a token that is not a hex SHA-256, a role, uses over the limit, a limit over 50, an expiry in the past.
    await expect(insert(`($1, $2, $3, 'editor', 1, 0, now() + interval '1 day')`, [trip.id, u, hash])).rejects.toMatchObject({ code: '23505' });
    await expect(insert(`($1, $2, 'plain-token', 'viewer', null, 0, now() + interval '1 day')`, [trip.id, u])).rejects.toMatchObject({
      constraint: 'trip_invite_links_token_hash_check',
    });
    await expect(insert(`($1, $2, $3, 'owner', null, 0, now() + interval '1 day')`, [trip.id, u, 'b'.repeat(64)])).rejects.toMatchObject({
      constraint: 'trip_invite_links_role_check',
    });
    await expect(insert(`($1, $2, $3, 'viewer', 1, 2, now() + interval '1 day')`, [trip.id, u, 'c'.repeat(64)])).rejects.toMatchObject({
      constraint: 'trip_invite_links_uses_check',
    });
    await expect(insert(`($1, $2, $3, 'viewer', 51, 0, now() + interval '1 day')`, [trip.id, u, 'd'.repeat(64)])).rejects.toMatchObject({
      constraint: 'trip_invite_links_max_uses_check',
    });
    await expect(insert(`($1, $2, $3, 'viewer', null, 0, now() - interval '1 day')`, [trip.id, u, 'e'.repeat(64)])).rejects.toMatchObject({
      constraint: 'trip_invite_links_expiry_check',
    });

    const sql = readFileSync(new URL('./migrations/0040_invitations.sql', import.meta.url).pathname, 'utf8');
    await db.pool.query(sql);
    expect(await q('SELECT count(*)::int AS n FROM trip_invite_links')).toEqual([{ n: 1 }]);
    await q(`DELETE FROM trips WHERE id = $1`, [trip.id]);
    expect(await q('SELECT count(*)::int AS n FROM trip_invite_links')).toEqual([{ n: 0 }]);
    const [other] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Porto') RETURNING id`, [u]);
    await insert(`($1, $2, $3, 'viewer', null, 0, now() + interval '1 day')`, [other.id, u, 'f'.repeat(64)]);
    await q(`DELETE FROM users WHERE id = $1`, [u]);
    expect(await q('SELECT count(*)::int AS n FROM trip_invite_links')).toEqual([{ n: 0 }]);
  });
});

describe('0041 row-level security policies (roadmap ficha 06)', () => {
  it('applies on a populated database, creates the policies with RLS left off (reads unchanged), and running it again is a no-op', async () => {
    db = await scratchDbAt('0039_place_bank');
    const u = await seedUser('rls@example.com');
    await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Kyoto')`, [u]);

    await db.migrateToLatest();

    expect(await q(`SELECT count(*)::int AS n FROM pg_policies WHERE policyname LIKE 'rls\\_%'`)).not.toEqual([{ n: 0 }]);
    expect(await q(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND (relrowsecurity OR relforcerowsecurity)`)).toEqual([]);
    // No setting, no RLS: the data reads as before.
    expect(await q('SELECT count(*)::int AS n FROM trips')).toEqual([{ n: 1 }]);

    const before = await q(`SELECT tablename, policyname, qual, with_check FROM pg_policies ORDER BY 1, 2`);
    const sql = readFileSync(new URL('./migrations/0041_rls_policies.sql', import.meta.url).pathname, 'utf8');
    await db.pool.query(sql);
    expect(await q(`SELECT tablename, policyname, qual, with_check FROM pg_policies ORDER BY 1, 2`)).toEqual(before);
  });
});

describe('0043 city of an idea', () => {
  it('keeps the ideas there were (of the whole trip), takes a city of the trip, a deleted city leaves its ideas; running it again is a no-op', async () => {
    db = await scratchDbAt('0039_place_bank');
    const u = await seedUser('bank-city@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Kansai') RETURNING id`, [u]);
    const [dest] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Kyoto', 'Japan') RETURNING id`, [trip.id]);
    await q(`INSERT INTO bank_places (trip_id, name) VALUES ($1, 'Old idea')`, [trip.id]);

    await db.migrateToLatest();

    expect(await q('SELECT name, destination_id FROM bank_places')).toEqual([{ name: 'Old idea', destination_id: null }]);
    await q(`INSERT INTO bank_places (trip_id, name, destination_id) VALUES ($1, 'Gion', $2)`, [trip.id, dest.id]);
    await expect(q(`INSERT INTO bank_places (trip_id, name, destination_id) VALUES ($1, 'x', 999999)`, [trip.id])).rejects.toMatchObject({ code: '23503' });

    const sql = readFileSync(new URL('./migrations/0043_bank_city.sql', import.meta.url).pathname, 'utf8');
    await db.pool.query(sql);
    await q(`DELETE FROM destinations WHERE id = $1`, [dest.id]);
    expect(await q('SELECT name, destination_id FROM bank_places ORDER BY id')).toEqual([
      { name: 'Old idea', destination_id: null },
      { name: 'Gion', destination_id: null },
    ]);
  });
});

describe('0044 address of a place', () => {
  it('keeps the places there were (without an address), takes one up to 500 characters and refuses a longer one; running it again is a no-op', async () => {
    db = await scratchDbAt('0043_bank_city');
    const u = await seedUser('activity-address@example.com');
    const [trip] = await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Lisbon') RETURNING id`, [u]);
    const [dest] = await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Lisbon', 'Portugal') RETURNING id`, [trip.id]);
    const [day] = await q(`INSERT INTO days (destination_id, date) VALUES ($1, '2027-05-01') RETURNING id`, [dest.id]);
    await q(`INSERT INTO activities (day_id, name) VALUES ($1, 'Old place')`, [day.id]);

    await db.migrateToLatest();

    expect(await q('SELECT name, address FROM activities')).toEqual([{ name: 'Old place', address: null }]);
    await q(`INSERT INTO activities (day_id, name, address) VALUES ($1, 'Tram 28', $2)`, [day.id, 'x'.repeat(500)]);
    await expect(q(`INSERT INTO activities (day_id, name, address) VALUES ($1, 'Too long', $2)`, [day.id, 'x'.repeat(501)])).rejects.toMatchObject({ code: '23514' });

    const sql = readFileSync(new URL('./migrations/0044_activity_address.sql', import.meta.url).pathname, 'utf8');
    await db.pool.query(sql);
    expect(await q('SELECT name, char_length(address) AS n FROM activities ORDER BY id')).toEqual([
      { name: 'Old place', n: null },
      { name: 'Tram 28', n: 500 },
    ]);
  });
});
