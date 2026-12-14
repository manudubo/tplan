import { describe, it, expect, expectTypeOf, beforeEach, afterAll, vi } from 'vitest';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { NeonHttpDatabase } from 'drizzle-orm/neon-http';
import { sql } from 'drizzle-orm';
import {
  closeDbPools,
  configurePgPool,
  createDb,
  getTripsByUser,
  InvalidDbDriverError,
  parseDbDriver,
  type Db,
  type Trip,
} from './index';
import { users } from './schema';
import { closeTestPool, insertTrip, insertUser, resetDb, testDatabaseUrl, testPool } from '../test-utils/db';

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

describe('createDb typing (ARCH-01)', () => {
  it('is typed as the NeonDb | PgDb union, not any', () => {
    expectTypeOf(createDb).returns.toEqualTypeOf<Db>();
    expectTypeOf<Db>().not.toBeAny();
    // Row types flow through query helpers instead of collapsing to any.
    expectTypeOf(getTripsByUser).returns.resolves.toEqualTypeOf<Trip[]>();
  });
});

describe('explicit driver selection (ARCH-02)', () => {
  it('parseDbDriver accepts exactly "pg" and "neon"', () => {
    expect(parseDbDriver('pg', 'neon')).toBe('pg');
    expect(parseDbDriver('neon', 'pg')).toBe('neon');
  });

  it('parseDbDriver falls back when unset or empty', () => {
    expect(parseDbDriver(undefined, 'neon')).toBe('neon');
    expect(parseDbDriver('', 'pg')).toBe('pg');
  });

  it.each(['PG', 'Neon', 'postgres', ' pg', 'pg ', 'mysql', 'undefined'])(
    'parseDbDriver rejects %j instead of guessing',
    (value) => {
      expect(() => parseDbDriver(value, 'neon')).toThrow(InvalidDbDriverError);
    },
  );

  it('the URL no longer decides: a Neon URL mentioning localhost still gets the Neon driver', () => {
    const url = 'postgresql://u:p@ep-x.neon.tech/db?sslmode=require&application_name=localhost-tunnel';
    expect(createDb(url, 'neon')).toBeInstanceOf(NeonHttpDatabase);
  });

  it('and a remote host can use node-postgres when asked (no connection opened until a query)', async () => {
    expect(createDb('postgresql://u:p@db.example.invalid:5432/x', 'pg')).toBeInstanceOf(NodePgDatabase);
    await closeDbPools();
  });
});

describe('createDb driver + pooling', () => {
  it('uses node-postgres for a local URL and actually queries the DB', async () => {
    const db = createDb(testDatabaseUrl(), 'pg');
    expect(db).toBeInstanceOf(NodePgDatabase);

    const me = await insertUser();
    const trip = await insertTrip(me.id);
    const rows = await getTripsByUser(db, me.id);
    expect(rows.map((t) => t.id)).toEqual([trip.id]);
  });

  it('uses the Neon HTTP driver for a remote URL without opening a connection', () => {
    const db = createDb('postgresql://u:p@ep-example-123.us-east-1.aws.neon.tech/neondb?sslmode=require', 'neon');
    expect(db).toBeInstanceOf(NeonHttpDatabase);
  });

  it('reuses one pool per connection string across calls', () => {
    const a = createDb(testDatabaseUrl(), 'pg') as unknown as { $client: unknown };
    const b = createDb(testDatabaseUrl(), 'pg') as unknown as { $client: unknown };
    expect(a.$client).toBe(b.$client);
  });

  it('60 concurrent "requests" do not open more than one pool worth of connections', async () => {
    await closeDbPools();
    const url = testDatabaseUrl();
    const dbName = new URL(url).pathname.slice(1);

    await Promise.all(
      Array.from({ length: 60 }, () => createDb(url, 'pg').select().from(users).limit(1)),
    );

    const { rows } = await testPool().query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1`,
      [dbName],
    );
    // node-postgres default max is 10; + this helper's own pool (max 10).
    expect(rows[0].n).toBeLessThanOrEqual(20);
  });

  it('closeDbPools ends the pools; the next createDb opens a fresh one that works', async () => {
    const before = createDb(testDatabaseUrl(), 'pg') as unknown as { $client: unknown };
    await closeDbPools();
    const after = createDb(testDatabaseUrl(), 'pg');
    expect((after as unknown as { $client: unknown }).$client).not.toBe(before.$client);
    await expect(after.select().from(users)).resolves.toEqual([]);
  });
});

describe('node-postgres pool resilience', () => {
  it('an idle pooled connection killed by the server does not crash the process; the next query reconnects', async () => {
    const url = testDatabaseUrl();
    const db = createDb(url, 'pg');
    await db.select().from(users); // leaves an idle client in the cached pool
    const pool = (db as unknown as { $client: { listenerCount(e: string): number } }).$client;
    // Without an 'error' listener, a server-side disconnect of an idle client
    // (DB restart, Neon idle timeout, DROP … FORCE) is an uncaught 'error'
    // event that kills the dev server / seed process.
    expect(pool.listenerCount('error')).toBeGreaterThan(0);
    const dbName = new URL(url).pathname.slice(1);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await testPool().query(
      `SELECT pg_terminate_backend(a.pid) FROM pg_stat_activity a
        WHERE a.datname = $1 AND a.pid <> pg_backend_pid() AND a.state = 'idle'`,
      [dbName],
    );
    await new Promise((r) => setTimeout(r, 200));
    await expect(createDb(url, 'pg').select().from(users)).resolves.toEqual([]);
    log.mockRestore();
  });
});

describe('session limits (audit 2026-12-12, DB-06 / BE-05)', () => {
  it('a pool configured with timeouts sets them on its sessions, and a runaway statement is cut', async () => {
    await closeDbPools();
    configurePgPool({ statement_timeout: 300, lock_timeout: 200, idle_in_transaction_session_timeout: 1_000 });
    try {
      const db = createDb(testDatabaseUrl(), 'pg');
      const show = async (name: string) =>
        ((await db.execute(sql.raw(`SHOW ${name}`))) as unknown as { rows: Record<string, string>[] }).rows[0]![name];
      expect(await show('statement_timeout')).toBe('300ms');
      expect(await show('lock_timeout')).toBe('200ms');
      expect(await show('idle_in_transaction_session_timeout')).toBe('1s');
      // 57014 query_canceled: the session gives the client back instead of holding it.
      await expect(db.execute(sql`SELECT pg_sleep(2)`)).rejects.toMatchObject({ cause: { code: '57014' } });
      await expect(db.select().from(users)).resolves.toEqual([]);
    } finally {
      await closeDbPools();
      configurePgPool({});
    }
  });
});
