import { neon } from '@neondatabase/serverless';
import { log } from '../observability/logger';
import { drizzle as drizzleNeon, type NeonHttpDatabase } from 'drizzle-orm/neon-http';
import { drizzle as drizzlePg, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import pg from 'pg';
import * as schema from './schema';

const { Pool } = pg;

// ---------------------------------------------------------------------------
// Dual-driver database factory, selected explicitly by DB_DRIVER (ARCH-02):
// - "neon": @neondatabase/serverless over HTTP — Cloudflare Workers (default
//           there; wrangler.toml sets it)
// - "pg":   node-postgres over TCP — Node processes (dev server, seed, tests);
//           works for local Postgres and for Neon's TCP endpoint alike
// It used to be guessed from a "localhost" substring in the URL, which picks
// the wrong driver for a tunnel or any Neon URL mentioning localhost.
// ---------------------------------------------------------------------------

export type DbDriver = 'pg' | 'neon';

/** Thrown for a DB_DRIVER value other than "pg" / "neon". */
export class InvalidDbDriverError extends Error {
  constructor(value: string) {
    super(`Invalid DB_DRIVER "${value}": expected "pg" or "neon"`);
    this.name = 'InvalidDbDriverError';
  }
}

/** Parse DB_DRIVER; unset/empty → `fallback` (the runtime's natural driver). */
export function parseDbDriver(value: string | undefined, fallback: DbDriver): DbDriver {
  if (value === undefined || value === '') return fallback;
  if (value === 'pg' || value === 'neon') return value;
  throw new InvalidDbDriverError(value);
}

export type Schema = typeof schema;
/** node-postgres (TCP) handle — local dev and tests. */
export type PgDb = NodePgDatabase<Schema>;
/** Neon serverless (HTTP) handle — production Workers. */
export type NeonDb = NeonHttpDatabase<Schema>;
/**
 * Either driver. Both share Drizzle's PgDatabase query-builder API, so query
 * helpers accept this union and keep full column/row typing (ARCH-01).
 */
export type Db = PgDb | NeonDb;

/**
 * The driver-agnostic base both handles extend. A few builder overloads (e.g.
 * `.returning({ col })`) cannot be resolved on the union; upcast with
 * `asPgDatabase(db)` for those calls — a widening, never a lie.
 */
export type PgDatabaseBase = PgDatabase<PgQueryResultHKT, Schema>;
export function asPgDatabase(db: Db): PgDatabaseBase {
  return db;
}

// One pool per connection string: a Pool per request would leak TCP
// connections (each keeps idle clients open), exhausting the server.
const pgPools = new Map<string, pg.Pool>();

/** Pool sizing/timeouts for pools created from now on (Node server only). */
export interface PgPoolOptions {
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  /**
   * Server-side limits set on every session of the pool (audit 2026-12-12, DB-06 / BE-05). Without them a slow query, a
   * lock waiting behind a migration or a transaction left open by an aborted request holds a pool client forever, and a
   * handful of those exhausts the pool. Milliseconds; 0 turns a limit off.
   */
  statement_timeout?: number;
  lock_timeout?: number;
  idle_in_transaction_session_timeout?: number;
}
let pgPoolOptions: PgPoolOptions = {};

/**
 * Set node-postgres pool limits before the first query. The self-hosted Node
 * server calls this from its validated env; without it pg's defaults apply
 * (10 clients, no connect timeout), which is what dev and tests use.
 */
export function configurePgPool(options: PgPoolOptions): void {
  pgPoolOptions = { ...options };
}

/** The shared pool of a connection string (created on first use). The RLS request scope takes connections from it. */
export function pgPoolFor(databaseUrl: string): pg.Pool {
  return pgPool(databaseUrl);
}

function pgPool(databaseUrl: string): pg.Pool {
  let pool = pgPools.get(databaseUrl);
  if (!pool) {
    pool = new Pool({ connectionString: databaseUrl, ...pgPoolOptions });
    // An idle client dropped by the server (restart, idle timeout) emits
    // 'error' on the pool; unhandled, that event kills the Node process.
    // The pool discards the client and reconnects on the next query.
    pool.on('error', (err) => log.error('db.pool_idle_client_error', { error: err }));
    pgPools.set(databaseUrl, pool);
  }
  return pool;
}

export function createDb(databaseUrl: string, driver: DbDriver): Db {
  if (driver === 'pg') {
    return drizzlePg(pgPool(databaseUrl), { schema });
  }

  const sql = neon(databaseUrl);
  return drizzleNeon(sql, { schema });
}

export const getDb = createDb;

/** Close every cached node-postgres pool (tests / graceful shutdown). */
export async function closeDbPools(): Promise<void> {
  const pools = [...pgPools.values()];
  pgPools.clear();
  await Promise.all(pools.map((p) => p.end()));
}

export { schema };

// ---------------------------------------------------------------------------
// Query helpers — re-exported so callers only need one import
// ---------------------------------------------------------------------------

export * from './queries/users';
export * from './queries/trips';
export * from './queries/destinations';
export * from './queries/days';
export * from './queries/activities';
export * from './queries/bank';
export * from './queries/transits';
export * from './queries/otp';
export * from './queries/collaborators';
export * from './queries/invitation-blocks';
export * from './queries/transfers';
export * from './queries/collab-notices';
export * from './queries/access';
