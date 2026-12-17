import type { Context } from 'hono';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import type pg from 'pg';
import { getDb, parseDbDriver, pgPoolFor, schema, type Db } from './index';
import type { Env } from '../types';
import { log } from '../observability/logger';

// ---------------------------------------------------------------------------
// Row-level security, request side (roadmap ficha 06, migration 0041, docs/security/rls-runbook.md).
//
// The policies of 0041 read four per-connection settings. With DB_RLS_CONTEXT=true (off by default) the DB middleware
// gives each request its own pooled connection (taken on the first query, not before) and sets them there:
//   app.auth_sub   the verified token's subject, from the start (provisioning reads and creates the users row by it)
//   app.user_id    users.id, as soon as provisioning knows it (middleware/user.ts)
//   app.share_slug the public share slug (routes/public.ts), app.feed_token the calendar token (routes/calendar.ts)
// They are SESSION settings on that one connection, not SET LOCAL inside one request-wide transaction. A request-wide
// transaction would change what the routes see: a statement that fails (a unique violation the route catches and
// answers) would abort everything after it, and idle_in_transaction_session_timeout (15 s) would cut a request that
// waits on the model or on Nominatim. So the settings live on the connection while the request holds it, the routes'
// own db.transaction() calls run on that same connection (savepoints inside it, as today), and at the end every setting
// is cleared before the connection goes back to the pool. If clearing fails, or the request failed, the connection is
// destroyed instead of returned, so no identity can reach the next request.
//
// Work that outlives the request (fire-and-forget events and notices) finds the connection already returned: its
// queries go to the pool with no identity, which the policies answer with zero rows (fail closed). The background work
// that needs data runs on the system handle instead.
//
// System handle: DATABASE_URL_JOBS, a role with BYPASSRLS and no DDL (deploy/selfhost/postgres/roles/jobs-role.sql).
// Used by the account sweeper and the privileged flows whose very job is to cross users: account recovery (looks the
// person up by address before any sign-in), account deletion, orphan healing and the invitation notice claims. Without
// DB_RLS_CONTEXT the system handle is the ordinary one, so nothing changes.
// ---------------------------------------------------------------------------

/** Tables protected by a policy in 0041. A new table must be added here or to RLS_EXCLUDED (rls-policies.test.ts). */
export const RLS_TABLES = [
  'users',
  'trips',
  'trip_covers',
  'trip_collaborators',
  'pending_email_invitations',
  'trip_transfers',
  'invitation_blocks',
  'trip_calendar_feeds',
  'credential_leases',
  'destinations',
  'hotels',
  'days',
  'activities',
  'bank_places',
  'transits',
  'email_otp_codes',
  'trip_budgets',
  'trip_expenses',
  'trip_fx_rates',
  'idempotency_keys',
  'activity_authors',
  'agent_proposals',
  'agent_runs',
] as const;

/** Tables left without a policy on purpose, and why. */
export const RLS_EXCLUDED: Readonly<Record<string, string>> = {
  app_events: 'product counters: no user id, only a keyed hash of the subject; written in the background',
  client_errors: 'anonymous browser error reports: no owner column',
  otp_failures: 'sign-in throttling keyed by a subject string, written before the caller has an identity',
  pending_recovery: 'account recovery is unauthenticated and keyed by address (it runs on the system handle anyway)',
  trip_invite_links:
    'joining is keyed by an unguessable token for someone who is not a member yet (the join runs on the system handle when RLS is on); the owner paths check the trip owner in the app',
};

export const RLS_SETTINGS = {
  userId: 'app.user_id',
  authSub: 'app.auth_sub',
  shareSlug: 'app.share_slug',
  feedToken: 'app.feed_token',
} as const;
export type RlsSetting = keyof typeof RLS_SETTINGS;

/** DB_RLS_CONTEXT=true|1: the middleware sends the request identity to Postgres. Off by default. */
export function rlsContextEnabled(env: Partial<Pick<Env, 'DB_RLS_CONTEXT'>> | undefined): boolean {
  const v = env?.DB_RLS_CONTEXT?.trim().toLowerCase();
  return v === 'true' || v === '1';
}

/** Why the RLS switch cannot work with this configuration, or null when it can (or is off). */
export function rlsConfigProblem(env: Partial<Pick<Env, 'DB_RLS_CONTEXT' | 'DB_DRIVER' | 'DATABASE_URL_JOBS'>>, fallbackDriver: 'pg' | 'neon'): string | null {
  if (!rlsContextEnabled(env)) return null;
  let driver: 'pg' | 'neon';
  try {
    driver = parseDbDriver(env.DB_DRIVER, fallbackDriver);
  } catch {
    return null; // reported by the driver check itself
  }
  // The Neon HTTP driver has no connection to keep a setting on between statements.
  if (driver !== 'pg') return 'DB_RLS_CONTEXT=true needs DB_DRIVER=pg (the Neon HTTP driver has no session to set the identity on)';
  const jobs = env.DATABASE_URL_JOBS?.trim();
  if (!jobs) return 'DB_RLS_CONTEXT=true needs DATABASE_URL_JOBS (a BYPASSRLS role for jobs and privileged flows; docs/security/rls-runbook.md)';
  if (!/^postgres(ql)?:\/\//.test(jobs)) return 'DATABASE_URL_JOBS must be a postgres:// or postgresql:// URL';
  return null;
}

/**
 * The handle for jobs and privileged flows: DATABASE_URL_JOBS when the RLS switch is on, the ordinary handle otherwise.
 * Null when the configuration is unusable (logged).
 */
export function systemDb(env: Partial<Env> | undefined): Db | null {
  if (!env?.DATABASE_URL) {
    log.error('db.not_configured', { reason: 'DATABASE_URL is not set' });
    return null;
  }
  if (rlsContextEnabled(env) && env.DATABASE_URL_JOBS) return getDb(env.DATABASE_URL_JOBS, 'pg');
  try {
    return getDb(env.DATABASE_URL, parseDbDriver(env.DB_DRIVER, 'neon'));
  } catch (err) {
    log.error('db.bad_driver', { error: err });
    return null;
  }
}

/** The system handle for a request: c.get('db') when the switch is off (same handle as today). */
export function systemDbFor(c: Context): Db {
  const env = c.env as Partial<Env> | undefined;
  const own = (c.get as (k: string) => Db | undefined)('db');
  if (!rlsContextEnabled(env)) {
    if (own) return own;
  } else {
    const sys = systemDb(env);
    if (sys) return sys;
  }
  const fallback = systemDb(env);
  if (!fallback) throw new Error('database is not configured');
  return fallback;
}

/**
 * One request's database scope: a drizzle handle bound to one pooled connection that carries the settings.
 * The connection is taken on the first query and returned by release().
 */
export interface RlsScope {
  readonly db: Db;
  /** Set (or clear, with null) one setting; applied now if the connection is held, else when it is taken. */
  set(name: RlsSetting, value: string | number | null): Promise<void>;
  /** Clear every setting and return the connection (destroy it when clearing fails or `failed`). Idempotent. */
  release(failed?: boolean): Promise<void>;
  /** True once a connection was taken (tests). */
  readonly connected: boolean;
}

const CLEAR_ALL = `SELECT ${Object.values(RLS_SETTINGS)
  .map((name) => `set_config('${name}', '', false)`)
  .join(', ')}`;

type QueryArgs = Parameters<pg.PoolClient['query']>;

export function openRlsScope(databaseUrl: string, initial: Partial<Record<RlsSetting, string | number | null>> = {}): RlsScope {
  const pool = pgPoolFor(databaseUrl);
  const values = new Map<RlsSetting, string>();
  for (const [k, v] of Object.entries(initial)) values.set(k as RlsSetting, v === null || v === undefined ? '' : String(v));

  let client: pg.PoolClient | undefined;
  let taking: Promise<pg.PoolClient> | undefined;
  let released = false;

  const apply = async (cl: pg.PoolClient, entries: Array<[RlsSetting, string]>) => {
    if (entries.length === 0) return;
    const text = `SELECT ${entries.map((_, i) => `set_config($${2 * i + 1}, $${2 * i + 2}, false)`).join(', ')}`;
    await cl.query(text, entries.flatMap(([k, v]) => [RLS_SETTINGS[k], v]));
  };

  const take = (): Promise<pg.PoolClient> => {
    taking ??= (async () => {
      const cl = await pool.connect();
      try {
        // A connection never carries an identity in from the pool: every setting is written, this request's value or
        // empty, in one round trip.
        const all = Object.keys(RLS_SETTINGS) as RlsSetting[];
        await apply(cl, all.map((k): [RlsSetting, string] => [k, values.get(k) ?? '']));
      } catch (err) {
        cl.release(err instanceof Error ? err : true);
        throw err;
      }
      client = cl;
      return cl;
    })();
    return taking;
  };

  // drizzle's node-postgres session only ever calls `query`. Not a Pool, so its transactions run on this connection.
  const facade = {
    query: async (...args: QueryArgs) => {
      if (released) return (pool.query as (...a: QueryArgs) => unknown)(...args);
      const cl = await take();
      return (cl.query as (...a: QueryArgs) => unknown)(...args);
    },
  };
  const db = drizzlePg(facade as unknown as pg.Pool, { schema }) as Db;

  return {
    db,
    get connected() {
      return client !== undefined;
    },
    async set(name, value) {
      const v = value === null ? '' : String(value);
      values.set(name, v);
      if (released) return;
      if (client) await apply(client, [[name, v]]);
    },
    async release(failed = false) {
      if (released) return;
      released = true;
      let cl = client;
      if (!cl && taking) cl = await taking.catch(() => undefined);
      if (!cl) return;
      if (failed) {
        cl.release(true);
        return;
      }
      try {
        await cl.query(CLEAR_ALL);
        cl.release();
      } catch (err) {
        log.error('db.rls_clear_failed', { error: err });
        cl.release(err instanceof Error ? err : true);
      }
    },
  };
}

const SCOPE_KEY = 'rlsScope';

export function rlsScopeOf(c: Context): RlsScope | undefined {
  return (c.get as (k: string) => RlsScope | undefined)(SCOPE_KEY);
}

export function attachRlsScope(c: Context, scope: RlsScope): void {
  (c.set as (k: string, v: unknown) => void)(SCOPE_KEY, scope);
}

/** Set one setting on the request's scope; a no-op when the switch is off (no scope). */
export async function setRlsContext(c: Context, name: RlsSetting, value: string | number | null): Promise<void> {
  await rlsScopeOf(c)?.set(name, value);
}
