/**
 * The request side of row-level security (db/rls.ts, migration 0041): the switch, the per-request connection and its
 * settings, and how the connection goes back to the pool. These run as the suite's superuser, which reads every row
 * whatever the settings say, so they check the settings themselves (current_setting), not what the policies filter
 * (rls-policies.test.ts does that).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools, pgPoolFor } from './index';
import { openRlsScope, rlsConfigProblem, rlsContextEnabled, RLS_SETTINGS, systemDb } from './rls';
import { dbMiddleware } from '../middleware/db';
import { ensureUserProvisioned } from '../middleware/user';
import { call } from '../test-utils/app';
import { closeTestPool, insertUser, resetDb, testDatabaseUrl, testEnv } from '../test-utils/db';
import type { ContextVariables, Env } from '../types';

const SETTINGS_SQL = `SELECT ${Object.values(RLS_SETTINGS)
  .map((n) => `current_setting('${n}', true) AS "${n}"`)
  .join(', ')}`;

type Settings = Record<string, string | null>;

async function settingsOf(db: { execute: (q: ReturnType<typeof sql.raw>) => Promise<{ rows: unknown[] }> }): Promise<Settings> {
  const { rows } = await db.execute(sql.raw(SETTINGS_SQL));
  return rows[0] as Settings;
}

/** Settings as a fresh connection of the pool sees them (null or '' = nothing set). */
async function poolSettings(url: string): Promise<string[]> {
  const pool = pgPoolFor(url);
  const clients = await Promise.all([pool.connect(), pool.connect()]);
  try {
    const out: string[] = [];
    for (const cl of clients) {
      const { rows } = await cl.query<Settings>(SETTINGS_SQL);
      out.push(...Object.values(rows[0]!).filter((v): v is string => typeof v === 'string' && v !== ''));
    }
    return out;
  } finally {
    for (const cl of clients) cl.release();
  }
}

afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});
afterEach(() => vi.restoreAllMocks());

describe('the switch', () => {
  it('is off unless DB_RLS_CONTEXT is true or 1', () => {
    expect(rlsContextEnabled({})).toBe(false);
    expect(rlsContextEnabled({ DB_RLS_CONTEXT: 'false' })).toBe(false);
    expect(rlsContextEnabled({ DB_RLS_CONTEXT: 'yes' })).toBe(false);
    expect(rlsContextEnabled({ DB_RLS_CONTEXT: 'true' })).toBe(true);
    expect(rlsContextEnabled({ DB_RLS_CONTEXT: ' 1 ' })).toBe(true);
  });

  it('on, it needs the pg driver and a postgres DATABASE_URL_JOBS; off, nothing is checked', () => {
    expect(rlsConfigProblem({ DB_RLS_CONTEXT: 'false', DB_DRIVER: 'neon' }, 'pg')).toBeNull();
    expect(rlsConfigProblem({ DB_RLS_CONTEXT: 'true', DB_DRIVER: 'neon', DATABASE_URL_JOBS: 'postgresql://j@h/d' }, 'pg')).toMatch(/DB_DRIVER=pg/);
    expect(rlsConfigProblem({ DB_RLS_CONTEXT: 'true' }, 'neon')).toMatch(/DB_DRIVER=pg/);
    expect(rlsConfigProblem({ DB_RLS_CONTEXT: 'true', DB_DRIVER: 'pg' }, 'pg')).toMatch(/DATABASE_URL_JOBS/);
    expect(rlsConfigProblem({ DB_RLS_CONTEXT: 'true', DB_DRIVER: 'pg', DATABASE_URL_JOBS: 'mysql://x' }, 'pg')).toMatch(/postgres/);
    expect(rlsConfigProblem({ DB_RLS_CONTEXT: 'true', DB_DRIVER: 'pg', DATABASE_URL_JOBS: 'postgresql://j@h/d' }, 'pg')).toBeNull();
  });

  it('the system handle is DATABASE_URL_JOBS only with the switch on', () => {
    // Same server, a different string: a different pool. Off, the jobs URL is ignored.
    const jobs = `${testDatabaseUrl()}?jobs=1`;
    const off = systemDb({ DATABASE_URL: testDatabaseUrl(), DB_DRIVER: 'pg', DATABASE_URL_JOBS: jobs });
    const on = systemDb({ DATABASE_URL: testDatabaseUrl(), DB_DRIVER: 'pg', DB_RLS_CONTEXT: 'true', DATABASE_URL_JOBS: jobs });
    expect((off as unknown as { $client: unknown }).$client).toBe(pgPoolFor(testDatabaseUrl()));
    expect((on as unknown as { $client: unknown }).$client).toBe(pgPoolFor(jobs));
  });
});

describe('openRlsScope', () => {
  const url = () => `${testDatabaseUrl()}?scope=1`;

  it('takes no connection until the first query, then carries the settings on it', async () => {
    const scope = openRlsScope(url(), { authSub: 'kc-1' });
    expect(scope.connected).toBe(false);
    await scope.set('userId', 42);
    expect(scope.connected).toBe(false);
    expect(await settingsOf(scope.db)).toMatchObject({ 'app.auth_sub': 'kc-1', 'app.user_id': '42', 'app.share_slug': '' });
    expect(scope.connected).toBe(true);
    await scope.set('userId', 43);
    expect(await settingsOf(scope.db)).toMatchObject({ 'app.user_id': '43' });
    await scope.release();
  });

  it("a route's own transaction runs on the same connection and sees the settings", async () => {
    const scope = openRlsScope(url(), { userId: 7 });
    const inside = await scope.db.transaction(async (tx) => settingsOf(tx));
    expect(inside['app.user_id']).toBe('7');
    await scope.release();
  });

  it('release clears every setting before the connection goes back: the next user of the pool sees nothing', async () => {
    const scope = openRlsScope(url(), { userId: 9, authSub: 'kc-9', shareSlug: 'x', feedToken: 'y' });
    await settingsOf(scope.db);
    await scope.release();
    expect(await poolSettings(url())).toEqual([]);
  });

  it('a failed request destroys its connection instead of returning it', async () => {
    const pool = pgPoolFor(url());
    const scope = openRlsScope(url(), { userId: 5 });
    await settingsOf(scope.db);
    const before = pool.totalCount;
    await scope.release(true);
    expect(pool.totalCount).toBe(before - 1);
    expect(await poolSettings(url())).toEqual([]);
  });

  it('after release, late queries (fire-and-forget work) run on the pool with no identity', async () => {
    const scope = openRlsScope(url(), { userId: 11 });
    await settingsOf(scope.db);
    await scope.release();
    expect(Object.values(await settingsOf(scope.db)).filter((v) => v)).toEqual([]);
    await scope.release(); // idempotent
  });
});

describe('dbMiddleware with DB_RLS_CONTEXT=true', () => {
  beforeEach(resetDb);

  function probeApp() {
    const app = new Hono<{ Bindings: Env; Variables: ContextVariables }>();
    app.use('*', async (c, next) => {
      c.set('user', { sub: 'kc-probe' } as ContextVariables['user']);
      await next();
    });
    app.use('*', dbMiddleware);
    app.get('/probe', async (c) => c.json(await settingsOf(c.get('db'))));
    return app;
  }
  const rlsEnv = (o: Partial<Env> = {}) => ({ ...testEnv(), DB_RLS_CONTEXT: 'true', DATABASE_URL_JOBS: testDatabaseUrl(), ...o });

  it('sends the token subject from the first statement; off, it sends nothing', async () => {
    const on = await probeApp().request('/probe', {}, rlsEnv());
    expect(await on.json()).toMatchObject({ 'app.auth_sub': 'kc-probe', 'app.user_id': '' });
    const off = await probeApp().request('/probe', {}, { ...testEnv(), DB_RLS_CONTEXT: 'false' });
    expect(Object.values((await off.json()) as Settings).filter((v) => v)).toEqual([]);
  });

  it('refuses to serve without DATABASE_URL_JOBS (500, logged), instead of running jobs under the policies', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await probeApp().request('/probe', {}, rlsEnv({ DATABASE_URL_JOBS: '' }));
    expect(res.status).toBe(500);
    expect(String(log.mock.calls[0]?.[0])).toContain('DATABASE_URL_JOBS');
  });

  it('a signed-in request runs as its users.id once provisioned, and leaves the pool clean', async () => {
    const user = await insertUser({ keycloak_id: 'kc-rls' });
    const env = rlsEnv();
    const app = new Hono<{ Bindings: Env; Variables: ContextVariables }>();
    app.use('*', async (c, next) => {
      c.set('user', { sub: 'kc-rls', email: user.email, email_verified: true } as ContextVariables['user']);
      await next();
    });
    app.use('*', dbMiddleware);
    app.get('/x', async (c) => {
      const before = await settingsOf(c.get('db'));
      let after: Settings | undefined;
      await ensureUserProvisioned(c, async () => {
        after = await settingsOf(c.get('db'));
      });
      return c.json({ before, after });
    });
    const body = (await (await app.request('/x', {}, env)).json()) as { before: Settings; after: Settings };
    expect(body.before).toMatchObject({ 'app.user_id': '', 'app.auth_sub': 'kc-rls' });
    expect(body.after).toMatchObject({ 'app.user_id': String(user.id), 'app.auth_sub': 'kc-rls' });
    expect(await poolSettings(env.DATABASE_URL)).toEqual([]);
    // And through the real app, end to end.
    expect((await call('GET', '/api/users/me', { sub: 'kc-rls', env })).status).toBe(200);
    expect(await poolSettings(env.DATABASE_URL)).toEqual([]);
  });
});
