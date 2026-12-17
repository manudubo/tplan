/**
 * Row-level security policies of migration 0041 (roadmap ficha 06), checked in the database itself.
 *
 * Each test runs in one transaction that is rolled back: it ENABLEs row-level security on every protected table (the
 * migration leaves it off), switches to a role that is neither owner, superuser nor BYPASSRLS (the shape of
 * travelmap_app), sets the per-request settings of one persona and counts what that persona can read and change.
 *
 * Personas on trip T (owned by O): E accepted editor, V accepted viewer, R accepted viewer who has an ownership offer
 * from O, P pending invitee, S a stranger who owns trip T2, the public share page of T, T's calendar feed, and no
 * setting at all.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import type pg from 'pg';
import { resetDb, testPool } from '../test-utils/db';
import { RLS_EXCLUDED, RLS_TABLES } from './rls';

const ROLE = 'tplan_rls_probe';
const SLUG = '0b9f3c2e-5a8d-4e71-9c06-2f4d8a1b7e55';
const FEED = 'A'.repeat(43);

type Persona = 'owner' | 'editor' | 'viewer' | 'recipient' | 'pending' | 'stranger' | 'share' | 'feed' | 'none';

interface Ids {
  O: number; E: number; V: number; R: number; P: number; S: number;
  T: number; T2: number; D1: number; D2: number; day: number; act: number;
}

let ids: Ids;

async function ensureProbeRole(pool: pg.Pool): Promise<void> {
  try {
    await pool.query(`CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT`);
  } catch (err) {
    // Another worker (or an earlier run on this cluster) made it first.
    if ((err as { code?: string }).code !== '42710' && (err as { code?: string }).code !== '23505') throw err;
  }
  await pool.query(`GRANT USAGE ON SCHEMA public, app_rls TO ${ROLE}`);
  await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE}`);
  await pool.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${ROLE}`);
}

async function one(pool: pg.Pool, text: string, params: unknown[] = []): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(text, params);
  return rows[0]!.id;
}

async function seed(pool: pg.Pool): Promise<Ids> {
  const user = (name: string) =>
    one(pool, `INSERT INTO users (keycloak_id, email, name, email_verified_at) VALUES ($1, $2, $1, now()) RETURNING id`, [
      `kc-${name}`,
      `${name}@example.test`,
    ]);
  const O = await user('owner');
  const E = await user('editor');
  const V = await user('viewer');
  const R = await user('recipient');
  const P = await user('pending');
  const S = await user('stranger');
  const T = await one(pool, `INSERT INTO trips (user_id, name, is_public, public_slug) VALUES ($1, 'T', true, $2) RETURNING id`, [O, SLUG]);
  const T2 = await one(pool, `INSERT INTO trips (user_id, name) VALUES ($1, 'T2') RETURNING id`, [S]);
  for (const [u, role, status] of [[E, 'editor', 'accepted'], [V, 'viewer', 'accepted'], [R, 'viewer', 'accepted'], [P, 'viewer', 'pending']] as const) {
    await pool.query(`INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status) VALUES ($1, $2, $3, $4, $5)`, [T, u, role, O, status]);
  }
  await pool.query(`INSERT INTO pending_email_invitations (trip_id, invited_by, email, role, expires_at) VALUES ($1, $2, 'nobody@example.test', 'viewer', now() + interval '1 day')`, [T, O]);
  await pool.query(`INSERT INTO trip_transfers (trip_id, from_user_id, to_user_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')`, [T, O, R]);
  await pool.query(`INSERT INTO invitation_blocks (user_id, blocked_user_id) VALUES ($1, $2)`, [S, O]);
  await pool.query(`INSERT INTO trip_calendar_feeds (trip_id, token) VALUES ($1, $2)`, [T, FEED]);
  await pool.query(`INSERT INTO credential_leases (user_id, held_until) VALUES ($1, now() + interval '1 minute')`, [O]);
  await pool.query(`INSERT INTO trip_covers (trip_id, content_type, data, width, height, version) VALUES ($1, 'image/webp', '\\x01'::bytea, 1, 1, '0123456789abcdef')`, [T]);
  const D1 = await one(pool, `INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Kyoto', 'JP') RETURNING id`, [T]);
  const D2 = await one(pool, `INSERT INTO destinations (trip_id, city_name, country, order_index) VALUES ($1, 'Osaka', 'JP', 1) RETURNING id`, [T]);
  await pool.query(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Lima', 'PE')`, [T2]);
  await pool.query(`INSERT INTO hotels (destination_id, name) VALUES ($1, 'Inn')`, [D1]);
  const day = await one(pool, `INSERT INTO days (destination_id, date) VALUES ($1, '2027-04-01') RETURNING id`, [D1]);
  const act = await one(pool, `INSERT INTO activities (day_id, name) VALUES ($1, 'Temple') RETURNING id`, [day]);
  await pool.query(`INSERT INTO activity_authors (activity_id, user_id) VALUES ($1, $2)`, [act, E]);
  await pool.query(`INSERT INTO bank_places (trip_id, name) VALUES ($1, 'Idea')`, [T]);
  await pool.query(`INSERT INTO transits (trip_id, from_destination_id, to_destination_id, mode) VALUES ($1, $2, $3, 'train')`, [T, D1, D2]);
  await pool.query(`INSERT INTO email_otp_codes (user_id, code_hash, expires_at) VALUES ($1, 'h', now() + interval '5 minutes')`, [O]);
  await pool.query(`INSERT INTO trip_budgets (trip_id, base_currency) VALUES ($1, 'EUR')`, [T]);
  await pool.query(`INSERT INTO trip_expenses (trip_id, kind, category, description, amount_minor, currency) VALUES ($1, 'planned', 'food', 'Ramen', 1000, 'JPY')`, [T]);
  await pool.query(`INSERT INTO trip_fx_rates (trip_id, currency, rate_e8, as_of) VALUES ($1, 'JPY', 600000, '2027-01-01')`, [T]);
  await pool.query(`INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, 'k1', $2)`, [O, 'a'.repeat(64)]);
  await pool.query(`INSERT INTO agent_runs (user_id, trip_id, provider, model, status, steps, request_chars, context_chars) VALUES ($1, $2, 'gemini', 'm', 'done', 1, 1, 1)`, [O, T]);
  await pool.query(`INSERT INTO agent_proposals (trip_id, user_id, change_set, op_count) VALUES ($1, $2, '{}'::jsonb, 1)`, [T, O]);
  return { O, E, V, R, P, S, T, T2, D1, D2, day, act };
}

function settingsOf(p: Persona): Record<string, string> {
  const uid = (id: number) => ({ 'app.user_id': String(id) });
  switch (p) {
    case 'owner': return uid(ids.O);
    case 'editor': return uid(ids.E);
    case 'viewer': return uid(ids.V);
    case 'recipient': return uid(ids.R);
    case 'pending': return uid(ids.P);
    case 'stranger': return uid(ids.S);
    case 'share': return { 'app.share_slug': SLUG };
    case 'feed': return { 'app.feed_token': FEED };
    case 'none': return {};
  }
}

/**
 * Run `body` as persona `p` with RLS enabled on every protected table, inside a transaction that is rolled back.
 * `q` runs one statement in its own savepoint and returns its row count, or the SQLSTATE when it fails.
 */
async function as<T>(p: Persona, body: (q: (text: string, params?: unknown[]) => Promise<number | string>, raw: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await testPool().connect();
  try {
    await client.query('BEGIN');
    for (const t of RLS_TABLES) await client.query(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
    await client.query(`SET LOCAL ROLE ${ROLE}`);
    for (const [k, v] of Object.entries(settingsOf(p))) await client.query('SELECT set_config($1, $2, true)', [k, v]);
    let n = 0;
    const q = async (text: string, params: unknown[] = []): Promise<number | string> => {
      const sp = `p${++n}`;
      await client.query(`SAVEPOINT ${sp}`);
      try {
        const r = await client.query(text, params);
        await client.query(`RELEASE SAVEPOINT ${sp}`);
        return r.rowCount ?? 0;
      } catch (err) {
        await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        return (err as { code?: string }).code ?? 'error';
      }
    };
    return await body(q, client);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

async function countAll(p: Persona): Promise<Record<string, number>> {
  return as(p, async (_q, client) => {
    const out: Record<string, number> = {};
    for (const t of RLS_TABLES) {
      const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`);
      out[t] = rows[0]!.n;
    }
    return out;
  });
}

const ZERO = Object.fromEntries(RLS_TABLES.map((t) => [t, 0])) as Record<(typeof RLS_TABLES)[number], number>;
/** What a member of T reads: the plan, the members, the working data. */
const MEMBER = {
  ...ZERO,
  users: 6, trips: 1, trip_covers: 1, trip_collaborators: 4, destinations: 2, hotels: 1, days: 1, activities: 1,
  bank_places: 1, transits: 1, activity_authors: 1,
};
/** What the public page and the calendar feed read: the plan only. */
const PLAN = { ...ZERO, trips: 1, destinations: 2, hotels: 1, days: 1, activities: 1, transits: 1 };

const EXPECTED: Record<Persona, Record<string, number>> = {
  owner: {
    ...MEMBER, pending_email_invitations: 1, trip_transfers: 1, invitation_blocks: 1, trip_calendar_feeds: 1,
    credential_leases: 1, email_otp_codes: 1, trip_budgets: 1, trip_expenses: 1, trip_fx_rates: 1, idempotency_keys: 1,
    agent_runs: 1, agent_proposals: 1,
  },
  editor: MEMBER,
  viewer: MEMBER,
  // The offer's recipient sees what accepting it rewrites (members, kept invitations, the feed), not the budget.
  recipient: { ...MEMBER, pending_email_invitations: 1, trip_transfers: 1, trip_calendar_feeds: 1 },
  // An invitee sees the trip's name and their own invitation, nothing of the plan.
  pending: { ...ZERO, users: 6, trips: 1, trip_collaborators: 1 },
  stranger: { ...ZERO, users: 6, trips: 1, destinations: 1, invitation_blocks: 1 },
  share: { ...PLAN, trip_covers: 1 },
  feed: { ...PLAN, trip_calendar_feeds: 1 },
  none: ZERO,
};

beforeAll(async () => {
  await ensureProbeRole(testPool());
});

beforeEach(async () => {
  await resetDb();
  ids = await seed(testPool());
});

afterAll(async () => {
  await resetDb();
});

// TEST_DB_RLS=1 (test-utils/rls-mode.ts) enables RLS on the template, as the runbook would: the two checks of the
// migration's own state then read the enabled state (migrations.test.ts checks 0041 on a fresh database either way).
const rlsMode = inject('rlsMode');

describe('migration 0041 ships the policies switched off', () => {
  it('no table has row-level security enabled, and none is ever forced', async () => {
    const { rows } = await testPool().query<{ relname: string; forced: boolean }>(
      `SELECT relname, relforcerowsecurity AS forced FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND (relrowsecurity OR relforcerowsecurity) ORDER BY 1`,
    );
    expect(rows).toEqual(rlsMode ? [...RLS_TABLES].sort().map((relname) => ({ relname, forced: false })) : []);
  });

  it('so the non-owner role still reads every row, with no setting at all (nothing changes until the runbook)', async () => {
    const client = await testPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ${ROLE}`);
      const { rows } = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM trips');
      expect(rows[0]!.n).toBe(rlsMode ? 0 : 2);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('the protected tables are exactly the ones with rls_ policies, and every table is either protected or excluded on purpose', async () => {
    const policies = await testPool().query<{ t: string }>(
      `SELECT DISTINCT tablename AS t FROM pg_policies WHERE schemaname = 'public' AND policyname LIKE 'rls\\_%' ORDER BY 1`,
    );
    expect(policies.rows.map((r) => r.t)).toEqual([...RLS_TABLES].sort());
    const tables = await testPool().query<{ t: string }>(`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`);
    const unclassified = tables.rows.map((r) => r.t).filter((t) => !(RLS_TABLES as readonly string[]).includes(t) && !(t in RLS_EXCLUDED));
    expect(unclassified).toEqual([]);
  });
});

describe('with row-level security enabled (as scripts/rls.sh enable all leaves it)', () => {
  it('a missing setting means zero rows in every protected table, not all rows', async () => {
    expect(await countAll('none')).toEqual(EXPECTED.none);
  });

  it('a malformed setting is no identity either', async () => {
    const counts = await as('none', async (_q, client) => {
      await client.query(`SELECT set_config('app.user_id', '1 OR true', true), set_config('app.share_slug', 'x', true)`);
      const { rows } = await client.query<{ n: number }>('SELECT (SELECT count(*) FROM trips) + (SELECT count(*) FROM users) AS n');
      return Number(rows[0]!.n);
    });
    expect(counts).toBe(0);
  });

  for (const p of ['owner', 'editor', 'viewer', 'recipient', 'pending', 'stranger', 'share', 'feed'] as const) {
    it(`${p}: reads exactly what the app lets them read`, async () => {
      expect(await countAll(p)).toEqual(EXPECTED[p]);
    });
  }

  const PLAN_UPDATES = [
    ['destinations', `UPDATE destinations SET city_name = city_name WHERE trip_id = $1`],
    ['hotels', `UPDATE hotels SET name = name`],
    ['days', `UPDATE days SET label = 'x'`],
    ['activities', `UPDATE activities SET notes = 'x'`],
    ['transits', `UPDATE transits SET notes = 'x' WHERE trip_id = $1`],
    ['bank_places', `UPDATE bank_places SET notes = 'x' WHERE trip_id = $1`],
  ] as const;

  /** One statement at a time: each runs in its own savepoint on the same connection. */
  async function planUpdates(q: (text: string, params?: unknown[]) => Promise<number | string>): Promise<Array<number | string>> {
    const out: Array<number | string> = [];
    for (const [, sql] of PLAN_UPDATES) out.push(await q(sql, sql.includes('$1') ? [ids.T] : []));
    return out;
  }

  it('owner: writes the plan, the trip, the budget and the members', async () => {
    const r = await as('owner', async (q) => ({
      plan: await planUpdates(q),
      trip: await q(`UPDATE trips SET name = 'T!' WHERE id = $1`, [ids.T]),
      budget: await q(`UPDATE trip_budgets SET base_currency = 'USD' WHERE trip_id = $1`, [ids.T]),
      role: await q(`UPDATE trip_collaborators SET role = 'editor' WHERE trip_id = $1 AND user_id = $2`, [ids.T, ids.V]),
      invite: await q(`INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by) VALUES ($1, $2, 'viewer', $3)`, [ids.T, ids.S, ids.O]),
      newDest: await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Nara', 'JP')`, [ids.T]),
      cover: await q(`DELETE FROM trip_covers WHERE trip_id = $1`, [ids.T]),
      newTrip: await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Mine') RETURNING id`, [ids.O]),
      othersTrip: await q(`INSERT INTO trips (user_id, name) VALUES ($1, 'Theirs')`, [ids.S]),
      strangerTrip: await q(`UPDATE trips SET name = 'x' WHERE id = $1`, [ids.T2]),
    }));
    expect(r.plan).toEqual([2, 1, 1, 1, 1, 1]);
    expect(r).toMatchObject({ trip: 1, budget: 1, role: 1, invite: 1, newDest: 1, cover: 1, newTrip: 1, othersTrip: '42501', strangerTrip: 0 });
  });

  it('editor: writes the plan but cannot change members, the budget, the cover or who owns the trip', async () => {
    const r = await as('editor', async (q) => ({
      plan: await planUpdates(q),
      newDest: await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Nara', 'JP')`, [ids.T]),
      // Editors take the trip's write lock, which needs the UPDATE policy (trip-write-lock.ts).
      lock: await q(`SELECT user_id FROM trips WHERE id = $1 FOR NO KEY UPDATE`, [ids.T]),
      steal: await q(`UPDATE trips SET user_id = $2 WHERE id = $1`, [ids.T, ids.E]),
      role: await q(`UPDATE trip_collaborators SET role = 'editor' WHERE trip_id = $1 AND user_id = $2`, [ids.T, ids.V]),
      remove: await q(`DELETE FROM trip_collaborators WHERE trip_id = $1 AND user_id = $2`, [ids.T, ids.V]),
      invite: await q(`INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by) VALUES ($1, $2, 'viewer', $3)`, [ids.T, ids.S, ids.E]),
      budget: await q(`UPDATE trip_budgets SET base_currency = 'USD' WHERE trip_id = $1`, [ids.T]),
      expense: await q(`INSERT INTO trip_expenses (trip_id, kind, category, description, amount_minor, currency) VALUES ($1, 'actual', 'food', 'x', 1, 'EUR')`, [ids.T]),
      cover: await q(`DELETE FROM trip_covers WHERE trip_id = $1`, [ids.T]),
      feed: await q(`DELETE FROM trip_calendar_feeds WHERE trip_id = $1`, [ids.T]),
      deleteTrip: await q(`DELETE FROM trips WHERE id = $1`, [ids.T]),
    }));
    expect(r.plan).toEqual([2, 1, 1, 1, 1, 1]);
    expect(r).toMatchObject({
      newDest: 1, lock: 1, steal: '42501', role: 0, remove: 0, invite: '42501', budget: 0, expense: '42501', cover: 0, feed: 0, deleteTrip: 0,
    });
  });

  it('viewer: only reads; cannot write the plan nor raise their own role', async () => {
    const r = await as('viewer', async (q) => ({
      plan: await planUpdates(q),
      newDest: await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Nara', 'JP')`, [ids.T]),
      trip: await q(`UPDATE trips SET name = 'x' WHERE id = $1`, [ids.T]),
      lock: await q(`SELECT user_id FROM trips WHERE id = $1 FOR NO KEY UPDATE`, [ids.T]),
      escalate: await q(`UPDATE trip_collaborators SET role = 'editor' WHERE trip_id = $1 AND user_id = $2`, [ids.T, ids.V]),
      // Leaving is theirs (DELETE of their own row), as in the app.
      leave: await q(`DELETE FROM trip_collaborators WHERE trip_id = $1 AND user_id = $2`, [ids.T, ids.V]),
    }));
    expect(r.plan).toEqual([0, 0, 0, 0, 0, 0]);
    expect(r).toMatchObject({ newDest: '42501', trip: 0, lock: 0, escalate: '42501', leave: 1 });
  });

  it('pending invitee: accepts their own invitation, nothing else', async () => {
    const r = await as('pending', async (q) => ({
      accept: await q(`UPDATE trip_collaborators SET status = 'accepted', accepted_at = now() WHERE trip_id = $1 AND user_id = $2`, [ids.T, ids.P]),
      asEditor: await q(`UPDATE trip_collaborators SET role = 'editor' WHERE trip_id = $1 AND user_id = $2`, [ids.T, ids.P]),
      others: await q(`UPDATE trip_collaborators SET status = 'pending' WHERE trip_id = $1 AND user_id <> $2`, [ids.T, ids.P]),
    }));
    expect(r).toMatchObject({ accept: 1, asEditor: '42501', others: 0 });
  });

  it('stranger: sees and changes nothing of trip T', async () => {
    const r = await as('stranger', async (q) => ({
      plan: await planUpdates(q),
      trip: await q(`UPDATE trips SET name = 'x' WHERE id = $1`, [ids.T]),
      del: await q(`DELETE FROM trips WHERE id = $1`, [ids.T]),
      join: await q(`INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status) VALUES ($1, $2, 'editor', $3, 'accepted')`, [ids.T, ids.S, ids.O]),
      newDest: await q(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Nara', 'JP')`, [ids.T]),
      otherUser: await q(`UPDATE users SET name = 'x' WHERE id = $1`, [ids.O]),
      ownTrip: await q(`UPDATE trips SET name = 'mine' WHERE id = $1`, [ids.T2]),
    }));
    expect(r.plan).toEqual([0, 0, 0, 0, 0, 0]);
    expect(r).toMatchObject({ trip: 0, del: 0, join: '42501', newDest: '42501', otherUser: 0, ownTrip: 1 });
  });

  it('public share: reads the plan of its trip only, writes nothing; a private trip shows nothing', async () => {
    const r = await as('share', async (q, client) => ({
      plan: await planUpdates(q),
      trip: await q(`UPDATE trips SET name = 'x' WHERE id = $1`, [ids.T]),
      // The owner stops sharing (as the system): the same slug now opens nothing.
      afterUnshare: await (async () => {
        await client.query('RESET ROLE');
        await client.query(`UPDATE trips SET is_public = false WHERE id = $1`, [ids.T]);
        await client.query(`SET LOCAL ROLE ${ROLE}`);
        const { rows } = await client.query<{ n: number }>('SELECT (SELECT count(*) FROM trips) + (SELECT count(*) FROM destinations) AS n');
        return Number(rows[0]!.n);
      })(),
    }));
    expect(r.plan).toEqual([0, 0, 0, 0, 0, 0]);
    expect(r).toMatchObject({ trip: 0, afterUnshare: 0 });
  });

  it('calendar feed: stamps its own feed row, writes nothing else', async () => {
    const r = await as('feed', async (q) => ({
      stamp: await q(`UPDATE trip_calendar_feeds SET content_hash = 'x' WHERE trip_id = $1`, [ids.T]),
      plan: await q(`UPDATE destinations SET city_name = 'x' WHERE trip_id = $1`, [ids.T]),
      drop: await q(`DELETE FROM trip_calendar_feeds WHERE trip_id = $1`, [ids.T]),
    }));
    expect(r).toEqual({ stamp: 1, plan: 0, drop: 0 });
  });

  it('the recipient of an ownership offer moves the trip to themselves, and only to themselves', async () => {
    const r = await as('recipient', async (q) => ({
      toOther: await q(`UPDATE trips SET user_id = $2 WHERE id = $1`, [ids.T, ids.S]),
      toSelf: await q(`UPDATE trips SET user_id = $2 WHERE id = $1`, [ids.T, ids.R]),
    }));
    expect(r).toEqual({ toOther: '42501', toSelf: 1 });
  });
});

describe('the policies stay cheap (ficha 06 metric: p95 of the trip routes)', () => {
  it('the setting readers carry no SET clause, so the planner inlines them', async () => {
    const { rows } = await testPool().query<{ f: string; config: string[] | null; lang: string }>(
      `SELECT p.proname AS f, p.proconfig AS config, l.lanname AS lang FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
        WHERE p.pronamespace = 'app_rls'::regnamespace AND p.proname IN ('uid', 'auth_sub', 'share_slug', 'feed_token') ORDER BY 1`,
    );
    expect(rows).toEqual(['auth_sub', 'feed_token', 'share_slug', 'uid'].map((f) => ({ f, config: null, lang: 'sql' })));
  });

  it('every SECURITY DEFINER helper is PL/pgSQL (its plan is kept per connection) and pins search_path', async () => {
    const { rows } = await testPool().query<{ f: string; lang: string; config: string[] | null }>(
      `SELECT p.proname AS f, l.lanname AS lang, p.proconfig AS config FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
        WHERE p.pronamespace = 'app_rls'::regnamespace AND p.prosecdef ORDER BY 1`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(13);
    for (const r of rows) {
      expect(r.lang, r.f).toBe('plpgsql');
      expect(r.config, r.f).toEqual(['search_path=pg_catalog, public']);
    }
  });

  it('the plan and visible sets call no other SECURITY DEFINER helper', async () => {
    const { rows } = await testPool().query<{ f: string; src: string }>(
      `SELECT proname AS f, prosrc AS src FROM pg_proc WHERE pronamespace = 'app_rls'::regnamespace AND proname IN ('plan_trip_ids', 'visible_trip_ids')`,
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.src, r.f).not.toMatch(/app_rls\.\w+_trip_ids\(/);
  });
});
