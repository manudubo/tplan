import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { closeDbPools, getDb } from '../db';
import {
  closeTestPool,
  insertActivity,
  insertDay,
  insertDestination,
  insertHotel,
  insertTrip,
  insertTripTree,
  insertUser,
  resetDb,
  testDatabaseUrl,
  testPool,
} from '../test-utils/db';
import { installFakeKeycloak, kcId, type FakeKeycloak } from '../test-utils/fake-keycloak';
import { actorHash } from '../observability/app-events';
import { upsertUser } from '../db';
import {
  __setDeletionStepHookForTests,
  purgeFinishedTombstones,
  TOMBSTONE_TTL_MS,
  continueAccountDeletion,
  deleteAccount,
  deletionAvailable,
  eraseAccountData,
  fenceAccount,
  LedgerError,
  setDeletionLedger,
  type DeletionStep,
} from './deletion';

// ACC-01: the state machine against a real Postgres and a fake Keycloak. Every step is run twice, a crash is
// injected after each step, and each Keycloak call is made to fail in turn.

let kc: FakeKeycloak;
let ledger: Set<string>;
let ledgerFails = false;
const db = () => getDb(testDatabaseUrl(), 'pg');

/** Done = the placeholder row is marked 'deleted' (it stays an hour as a fence; see TOMBSTONE_TTL_MS). */
async function finished(id: number): Promise<boolean> {
  const { rows } = await testPool().query('SELECT deletion_state FROM users WHERE id = $1', [id]);
  return rows.length === 0 || rows[0].deletion_state === 'deleted';
}

beforeEach(async () => {
  await resetDb();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  kc = installFakeKeycloak();
  ledger = new Set();
  ledgerFails = false;
  setDeletionLedger({
    async record(sub) {
      if (ledgerFails) throw new LedgerError();
      ledger.add(sub);
    },
  });
});
afterEach(() => {
  __setDeletionStepHookForTests(undefined);
  setDeletionLedger(null);
  kc.uninstall();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

async function count(table: string, where = 'true'): Promise<number> {
  const { rows } = await testPool().query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`);
  return rows[0].n as number;
}

/** A person with everything the deletion has to reach, plus a Keycloak user for them. */
async function seedPerson(overrides: Parameters<typeof insertUser>[0] = {}) {
  const sub = kcId();
  kc.add(sub);
  const tree = await insertTripTree({ keycloak_id: sub, ...overrides });
  await insertTrip(tree.user.id, { is_public: true, name: 'Shared' });
  const dest2 = await insertDestination(tree.trip.id, { city_name: 'Kyoto' });
  await insertHotel(dest2.id);
  const day2 = await insertDay(dest2.id);
  await insertActivity(day2.id);
  await testPool().query(
    `INSERT INTO email_otp_codes (user_id, code_hash, expires_at, purpose) VALUES ($1, 'h', now() + interval '10 minutes', 'login'), ($1, 'h2', now() - interval '1 day', 'recovery')`,
    [tree.user.id],
  );
  await testPool().query(
    `INSERT INTO pending_recovery (email, keycloak_id, code_hash, expires_at) VALUES ($1, $2, 'pending-hash', now() + interval '10 minutes')`,
    [tree.user.email, sub],
  );
  // AU-02 counters: the account rows and the per-network rows of recovery (`<subject>|r:<hash>`).
  await testPool().query(
    `INSERT INTO otp_failures (subject, purpose, failures) VALUES ($1, 'recovery', 3), ($1 || '|r:net-hash', 'recovery', 3), ($2, 'recovery', 1), ($2 || '|r:net-hash', 'recovery', 1)`,
    [`u:${tree.user.id}`, `k:${sub}`],
  );
  const actor = await actorHash(kc.env.EVENTS_HMAC_SECRET, sub);
  await testPool().query(`INSERT INTO app_events (event_type, actor) VALUES ('trip_created', $1), ('trip_shared', $1)`, [actor]);
  return { ...tree, sub, actor: actor! };
}

describe('deletionAvailable', () => {
  it('needs the Keycloak service account, and outside development also the ledger', () => {
    expect(deletionAvailable(kc.env)).toBe(true);
    expect(deletionAvailable({ ...kc.env, KEYCLOAK_RECOVERY_CLIENT_SECRET: '' })).toBe(false);
    setDeletionLedger(null);
    expect(deletionAvailable({ ...kc.env, ENVIRONMENT: 'development' })).toBe(true);
    expect(deletionAvailable({ ...kc.env, ENVIRONMENT: 'production' })).toBe(false);
    expect(deletionAvailable({ ...kc.env, ENVIRONMENT: undefined })).toBe(false);
  });
});

describe('deleteAccount: the whole path', () => {
  it('erases the person everywhere, and nothing of anyone else', async () => {
    const a = await seedPerson();
    const b = await seedPerson();

    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleted');

    expect(await finished(a.user.id)).toBe(true);
    expect(await count('trips', `user_id = ${a.user.id}`)).toBe(0);
    expect(await count('email_otp_codes', `user_id = ${a.user.id}`)).toBe(0);
    expect((await testPool().query('SELECT email FROM pending_recovery WHERE keycloak_id=$1', [a.sub])).rows).toHaveLength(0);
    expect((await testPool().query('SELECT email FROM pending_recovery WHERE keycloak_id=$1', [b.sub])).rows).toEqual([{ email: b.user.email }]);
    expect(await count('app_events', `actor = '${a.actor}'`)).toBe(0);
    const failuresOf = (p: { user: { id: number }; sub: string }) =>
      count('otp_failures', `split_part(subject, '|', 1) IN ('u:${p.user.id}', 'k:${p.sub}')`);
    expect(await failuresOf(a)).toBe(0);
    expect(await failuresOf(b)).toBe(4);
    // The cascade went all the way down: no orphan rows in any child table.
    expect(await count('destinations', `trip_id NOT IN (SELECT id FROM trips)`)).toBe(0);
    expect(await count('hotels', `destination_id NOT IN (SELECT id FROM destinations)`)).toBe(0);
    expect(await count('days', `destination_id NOT IN (SELECT id FROM destinations)`)).toBe(0);
    expect(await count('activities', `day_id NOT IN (SELECT id FROM days)`)).toBe(0);
    // The share link goes with the trip.
    expect(await count('trips', `public_slug IS NOT NULL AND user_id = ${a.user.id}`)).toBe(0);

    expect(kc.users.has(a.sub)).toBe(false);
    expect(kc.loggedOut).toContain(a.sub);
    expect([...ledger]).toEqual([a.sub]);

    // The second person is whole.
    expect(await count('users', `id = ${b.user.id}`)).toBe(1);
    expect(await count('trips', `user_id = ${b.user.id}`)).toBe(2);
    expect(await count('email_otp_codes', `user_id = ${b.user.id}`)).toBe(2);
    expect(await count('app_events', `actor = '${b.actor}'`)).toBe(2);
    expect(await count('activities')).toBe(2); // b's two
    expect(kc.users.has(b.sub)).toBe(true);
    expect(kc.users.get(b.sub)!.enabled).toBe(true);
  });

  it('removes "Added by" of the places the person created on somebody else\'s trip; the places stay (WP-16)', async () => {
    const a = await seedPerson();
    const b = await seedPerson();
    // a created two places on b's trip, b created one of their own.
    const day = (await testPool().query('SELECT d.id FROM days d JOIN destinations x ON x.id = d.destination_id WHERE x.trip_id = $1 LIMIT 1', [b.trip.id])).rows[0].id as number;
    const mine = await testPool().query(`INSERT INTO activities (day_id, name, order_index) VALUES ($1, 'A1', 8), ($1, 'A2', 9) RETURNING id`, [day]);
    const theirs = await testPool().query(`INSERT INTO activities (day_id, name, order_index) VALUES ($1, 'B1', 10) RETURNING id`, [day]);
    for (const r of mine.rows) await testPool().query('INSERT INTO activity_authors (activity_id, user_id) VALUES ($1, $2)', [r.id, a.user.id]);
    await testPool().query('INSERT INTO activity_authors (activity_id, user_id) VALUES ($1, $2)', [theirs.rows[0].id, b.user.id]);

    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleted');

    expect(await count('activity_authors', `user_id = ${a.user.id}`)).toBe(0);
    expect(await count('activity_authors', `user_id = ${b.user.id}`)).toBe(1);
    expect(await count('activities', `name IN ('A1', 'A2')`)).toBe(2);
  });

  it("removes the planner agent's runs and proposals of the person, also on somebody else's trip; b's stay (0038)", async () => {
    const a = await seedPerson();
    const b = await seedPerson();
    const changeSet = (tripId: number) => JSON.stringify({ tripId, rationales: ['x'], ops: [{ op: 'remove_place', placeId: 1, ifMatch: 1 }] });
    const add = async (userId: number, tripId: number) => {
      const p = await testPool().query(`INSERT INTO agent_proposals (trip_id, user_id, change_set, op_count) VALUES ($1, $2, $3::jsonb, 1) RETURNING id`, [tripId, userId, changeSet(tripId)]);
      await testPool().query(
        `INSERT INTO agent_runs (user_id, trip_id, provider, model, status, steps, request_chars, context_chars, proposal_id)
         VALUES ($1, $2, 'gemini', 'gemini-3.6-flash', 'done', 2, 10, 100, $3)`,
        [userId, tripId, p.rows[0].id],
      );
    };
    await add(a.user.id, a.trip.id);
    await add(a.user.id, b.trip.id); // a ran the agent on b's trip (as a collaborator)
    await add(b.user.id, b.trip.id);

    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleted');

    expect(await count('agent_runs', `user_id = ${a.user.id}`)).toBe(0);
    expect(await count('agent_proposals', `user_id = ${a.user.id}`)).toBe(0);
    expect(await count('agent_runs', `user_id = ${b.user.id} AND proposal_id IS NOT NULL`)).toBe(1);
    expect(await count('agent_proposals', `user_id = ${b.user.id}`)).toBe(1);
  });

  it('disables and ends sessions BEFORE it deletes (order of the Keycloak calls)', async () => {
    const a = await seedPerson();
    await deleteAccount(kc.env, db(), a.user.id);
    const stages = kc.calls.filter((c) => c.stage !== 'token').map((c) => c.stage);
    expect(stages).toEqual(['disable', 'logout', 'delete']);
  });

  it('asking again after it finished is a harmless "deleted"', async () => {
    const a = await seedPerson();
    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleted');
    const calls = kc.calls.length;
    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleted');
    expect(kc.calls.length).toBe(calls); // nothing was asked of Keycloak
    expect([...ledger]).toEqual([a.sub]);
  });

  it('works for an account Keycloak no longer has (404 on every call counts as done)', async () => {
    const a = await seedPerson();
    kc.users.delete(a.sub);
    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleted');
    expect(await count('users', `deletion_state IS DISTINCT FROM 'deleted'`)).toBe(0);
    expect([...ledger]).toEqual([a.sub]);
  });

  it('a subject that is not a Keycloak id never reaches Keycloak', async () => {
    const t = await insertTripTree({ keycloak_id: 'kc-not-a-uuid' });
    expect(await deleteAccount(kc.env, db(), t.user.id)).toBe('deleted');
    expect(kc.calls).toEqual([]);
    expect(await count('trips')).toBe(0);
  });

  it('a 500-trip account goes in one pass', async () => {
    const a = await seedPerson();
    await testPool().query(
      `WITH t AS (INSERT INTO trips (user_id, name) SELECT $1, 'T' || g FROM generate_series(1, 500) g RETURNING id)
       INSERT INTO destinations (trip_id, city_name, country) SELECT id, 'C', 'Japan' FROM t`,
      [a.user.id],
    );
    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleted');
    expect(await count('trips')).toBe(0);
    expect(await count('destinations')).toBe(0);
  });

  it('5 parallel requests: every one finishes, one ledger line, one Keycloak user deleted', async () => {
    const a = await seedPerson();
    const results = await Promise.all(Array.from({ length: 5 }, () => deleteAccount(kc.env, db(), a.user.id).catch((e: unknown) => e)));
    for (const r of results) expect(['deleted', 'deleting']).toContain(r);
    // Whatever interleaving happened, one more call settles it.
    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleted');
    expect(await count('users', `deletion_state IS DISTINCT FROM 'deleted'`)).toBe(0);
    expect([...ledger]).toEqual([a.sub]);
    expect(kc.users.has(a.sub)).toBe(false);
  });
});

describe('step 1: the fence', () => {
  it('marks the row and moves the security epoch to now; a second fence keeps the first request time', async () => {
    const a = await seedPerson();
    const first = (await fenceAccount(db(), a.user.id))!;
    expect(first.deletion_state).toBe('deleting');
    expect(first.deletion_requested_at).toBeInstanceOf(Date);
    expect(Math.abs(first.tokens_valid_after!.getTime() - Date.now())).toBeLessThan(5000);
    const second = (await fenceAccount(db(), a.user.id))!;
    expect(second.deletion_requested_at!.getTime()).toBe(first.deletion_requested_at!.getTime());
    expect(second.tokens_valid_after!.getTime()).toBeGreaterThanOrEqual(first.tokens_valid_after!.getTime());
    // Fencing alone erases nothing.
    expect(await count('trips', `user_id = ${a.user.id}`)).toBe(2);
  });

  it('never moves the epoch backwards', async () => {
    const future = new Date(Date.now() + 3_600_000);
    const a = await seedPerson({ tokens_valid_after: future });
    const row = (await fenceAccount(db(), a.user.id))!;
    expect(row.tokens_valid_after!.getTime()).toBe(future.getTime());
  });

  it('a user that does not exist is simply gone', async () => {
    expect(await fenceAccount(db(), 987654)).toBeUndefined();
    expect(await deleteAccount(kc.env, db(), 987654)).toBe('deleted');
  });
});

describe('step 3: the erase statement', () => {
  it('refuses a row that is not in a deletion and deletes NOTHING (a data-modifying CTE runs regardless of its UPDATE)', async () => {
    const a = await seedPerson();
    await expect(eraseAccountData(kc.env, db(), a.user)).rejects.toThrow(/not in a deletion/);
    expect(await count('trips', `user_id = ${a.user.id}`)).toBe(2);
    expect(await count('email_otp_codes', `user_id = ${a.user.id}`)).toBe(2);
    expect((await testPool().query('SELECT email FROM pending_recovery WHERE keycloak_id=$1', [a.sub])).rows).toHaveLength(1);
    expect(await count('app_events', `actor = '${a.actor}'`)).toBe(2);
    expect((await testPool().query('SELECT email FROM users WHERE id = $1', [a.user.id])).rows[0].email).toBe(a.user.email);
  });

  it('turns the row into a placeholder with no personal field, and frees the address', async () => {
    const a = await seedPerson({ email: 'ana@example.com', name: 'Ana', avatar_url: 'https://x/y.png', preferences: { lang: 'es' }, email_verified_at: new Date() });
    await fenceAccount(db(), a.user.id);
    const counts = await eraseAccountData(kc.env, db(), a.user);
    expect(counts).toEqual({ trips: 2, otp_codes: 2, events: 2 });
    const { rows } = await testPool().query('SELECT * FROM users WHERE id = $1', [a.user.id]);
    expect(rows[0]).toMatchObject({
      email: `deleted-${a.user.id}@invalid`,
      name: '',
      avatar_url: null,
      preferences: {},
      email_verified_at: null,
      deletion_state: 'erased',
    });
    // The address is usable by a new account at once.
    await expect(insertUser({ email: 'ana@example.com' })).resolves.toBeDefined();
  });

  it('with no HMAC secret there is no actor to match: events of NOBODY are not touched', async () => {
    const a = await seedPerson();
    await testPool().query(`INSERT INTO app_events (event_type, actor) VALUES ('ratelimit', NULL)`);
    await fenceAccount(db(), a.user.id);
    const counts = await eraseAccountData({ ...kc.env, EVENTS_HMAC_SECRET: '' }, db(), a.user);
    expect(counts.events).toBe(0);
    expect(await count('app_events', 'actor IS NULL')).toBe(1);
  });
});

describe('crash injected after each step: the retry finishes, from the recorded state', () => {
  const STEPS: DeletionStep[] = ['fence', 'disable', 'erase', 'ledger', 'delete', 'finish'];
  it.each(STEPS)('crash after %s', async (step) => {
    const a = await seedPerson();
    const b = await seedPerson();
    __setDeletionStepHookForTests((s) => {
      if (s === step) throw new Error('simulated crash');
    });
    await expect(deleteAccount(kc.env, db(), a.user.id)).rejects.toThrow('simulated crash');

    // What a crash leaves behind is consistent with the order of the steps.
    const row = (await testPool().query('SELECT deletion_state FROM users WHERE id = $1', [a.user.id])).rows[0] as { deletion_state: string } | undefined;
    if (step === 'finish') expect(row?.deletion_state).toBe('deleted');
    else if (step === 'fence' || step === 'disable') expect(row?.deletion_state).toBe('deleting');
    else expect(row?.deletion_state).toBe('erased');
    if (step === 'fence' || step === 'disable') expect(await count('trips', `user_id = ${a.user.id}`)).toBe(2);
    else expect(await count('trips', `user_id = ${a.user.id}`)).toBe(0);

    __setDeletionStepHookForTests(undefined);
    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleted');
    expect(await finished(a.user.id)).toBe(true);
    expect(await count('trips', `user_id = ${a.user.id}`)).toBe(0);
    expect(kc.users.has(a.sub)).toBe(false);
    expect([...ledger]).toEqual([a.sub]);
    // The other person never noticed.
    expect(await count('trips', `user_id = ${b.user.id}`)).toBe(2);
    expect(kc.users.get(b.sub)?.enabled).toBe(true);
  });

  it('the sweeper entry point (continueAccountDeletion) resumes an erased row without touching the data again', async () => {
    const a = await seedPerson();
    __setDeletionStepHookForTests((s) => {
      if (s === 'erase') throw new Error('simulated crash');
    });
    await expect(deleteAccount(kc.env, db(), a.user.id)).rejects.toThrow();
    __setDeletionStepHookForTests(undefined);
    const disables = kc.count('disable');
    expect(await continueAccountDeletion(kc.env, db(), a.user.id)).toBe('deleted');
    expect(kc.count('disable')).toBe(disables); // the account was already disabled: not asked again
  });

  it('refuses to continue a row that is not in a deletion', async () => {
    const a = await seedPerson();
    await expect(continueAccountDeletion(kc.env, db(), a.user.id)).rejects.toThrow(/not in a deletion/);
    expect(await count('trips', `user_id = ${a.user.id}`)).toBe(2);
  });
});

describe('Keycloak failing at each call', () => {
  const state = async (id: number) =>
    (await testPool().query('SELECT deletion_state, deletion_attempts FROM users WHERE id = $1', [id])).rows[0] as
      | { deletion_state: string; deletion_attempts: number }
      | undefined;

  it.each([
    ['token', '503'],
    ['token', 'throw'],
    ['disable', '500'],
    ['disable', 'throw'],
    ['logout', '503'],
  ] as const)('%s answers %s (step 2): nothing is erased, the account stays marked, the retry completes', async (stage, mode) => {
    const a = await seedPerson();
    kc.fail(stage, mode);
    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleting');

    expect(await state(a.user.id)).toEqual({ deletion_state: 'deleting', deletion_attempts: 1 });
    expect(await count('trips', `user_id = ${a.user.id}`)).toBe(2); // the data goes only after the account is inert
    expect(ledger.size).toBe(0);
    expect(kc.users.has(a.sub)).toBe(true);

    kc.heal();
    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleted');
    expect(await count('users', `deletion_state IS DISTINCT FROM 'deleted'`)).toBe(0);
    expect(kc.users.has(a.sub)).toBe(false);
    expect([...ledger]).toEqual([a.sub]);
  });

  it.each([
    ['delete', '503'],
    ['delete', '500'],
    ['delete', 'throw'],
  ] as const)('%s answers %s (step 5): the data is already gone, the Keycloak user is disabled, the ledger has the id', async (stage, mode) => {
    const a = await seedPerson();
    kc.fail(stage, mode);
    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleting');

    expect(await state(a.user.id)).toEqual({ deletion_state: 'erased', deletion_attempts: 1 });
    expect(await count('trips', `user_id = ${a.user.id}`)).toBe(0);
    expect(kc.users.get(a.sub)?.enabled).toBe(false);
    expect([...ledger]).toEqual([a.sub]);

    kc.heal();
    expect(await continueAccountDeletion(kc.env, db(), a.user.id)).toBe('deleted');
    expect(await count('users', `deletion_state IS DISTINCT FROM 'deleted'`)).toBe(0);
    expect(kc.users.has(a.sub)).toBe(false);
  });

  it('attempts are counted on every failure, and the answer never carries a Keycloak detail', async () => {
    const a = await seedPerson();
    kc.fail('disable', '503');
    await deleteAccount(kc.env, db(), a.user.id);
    await deleteAccount(kc.env, db(), a.user.id);
    await deleteAccount(kc.env, db(), a.user.id);
    expect((await state(a.user.id))!.deletion_attempts).toBe(3);
    const logged = JSON.stringify(vi.mocked(console.warn).mock.calls) + JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).not.toContain('do-not-leak');
    expect(logged).not.toContain(a.user.email);
    expect(logged).not.toContain('fake-service-token');
  });

  it('a database error is NOT swallowed as "deleting": it is counted and rethrown (a 500, not a false 202)', async () => {
    const a = await seedPerson();
    __setDeletionStepHookForTests((s) => {
      if (s === 'disable') throw new TypeError('db exploded');
    });
    await expect(deleteAccount(kc.env, db(), a.user.id)).rejects.toThrow('db exploded');
    expect((await state(a.user.id))!.deletion_attempts).toBe(1);
  });
});

describe('step 6: the finished placeholder row', () => {
  it('holds no personal field, only the Keycloak id, and is purged only after TOMBSTONE_TTL_MS', async () => {
    const a = await seedPerson({ email: 'ana@example.com', name: 'Ana' });
    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleted');
    const { rows } = await testPool().query('SELECT * FROM users WHERE id = $1', [a.user.id]);
    expect(rows[0]).toMatchObject({ keycloak_id: a.sub, email: `deleted-${a.user.id}@invalid`, name: '', avatar_url: null, preferences: {}, deletion_state: 'deleted' });
    expect(JSON.stringify(rows[0])).not.toContain('ana@example.com');

    expect(await purgeFinishedTombstones(db())).toBe(0);
    expect(await purgeFinishedTombstones(db(), new Date(Date.now() + TOMBSTONE_TTL_MS - 60_000))).toBe(0);
    expect(await purgeFinishedTombstones(db(), new Date(Date.now() + TOMBSTONE_TTL_MS + 60_000))).toBe(1);
    expect(await count('users')).toBe(0);
  });

  it('never purges a row that is still being deleted, however old', async () => {
    const a = await seedPerson();
    await fenceAccount(db(), a.user.id);
    await testPool().query(`UPDATE users SET updated_at = now() - interval '2 days'`);
    expect(await purgeFinishedTombstones(db())).toBe(0);
    expect(await count('users')).toBe(1);
  });

  it('a stale token of the deleted person does not write their e-mail and name back', async () => {
    const a = await seedPerson({ email: 'ana@example.com', name: 'Ana' });
    await deleteAccount(kc.env, db(), a.user.id);
    const { user, created } = await upsertUser(db(), { keycloak_id: a.sub, email: 'ana@example.com', name: 'Ana', email_verified: true });
    expect(created).toBe(false);
    expect(user.deletion_state).toBe('deleted');
    const { rows } = await testPool().query('SELECT email, name FROM users WHERE keycloak_id = $1', [a.sub]);
    expect(rows).toEqual([{ email: `deleted-${a.user.id}@invalid`, name: '' }]);
    expect(await count('users')).toBe(1); // and no second row was created for the same subject
  });
});

describe('the ledger', () => {
  it('a write failure stops BEFORE the Keycloak user is deleted, and the retry records it once', async () => {
    const a = await seedPerson();
    ledgerFails = true;
    expect(await deleteAccount(kc.env, db(), a.user.id)).toBe('deleting');
    expect(kc.users.has(a.sub)).toBe(true); // still there: the ledger comes first, so a restore can always replay it
    expect(await count('trips', `user_id = ${a.user.id}`)).toBe(0);

    ledgerFails = false;
    expect(await continueAccountDeletion(kc.env, db(), a.user.id)).toBe('deleted');
    expect([...ledger]).toEqual([a.sub]);
    expect(kc.users.has(a.sub)).toBe(false);
  });

  it('production without a ledger refuses to run the step at all; development skips it', async () => {
    const a = await seedPerson();
    setDeletionLedger(null);
    const prod = { ...kc.env, ENVIRONMENT: 'production' };
    await fenceAccount(db(), a.user.id);
    expect(await continueAccountDeletion(prod, db(), a.user.id)).toBe('deleting');
    expect(kc.users.has(a.sub)).toBe(true);

    expect(await continueAccountDeletion({ ...kc.env, ENVIRONMENT: 'development' }, db(), a.user.id)).toBe('deleted');
    expect(await count('users', `deletion_state IS DISTINCT FROM 'deleted'`)).toBe(0);
  });
});
