import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

// Real routes + real Postgres; only JWT verification is faked (ARCH-03).
vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools, createDb, type Db } from '../db';
import { runIdempotent } from '../db/queries/idempotency';
import { eraseAccountData, fenceAccount } from '../account/deletion';
import { call } from '../test-utils/app';
import {
  closeTestPool,
  insertActivity,
  insertDay,
  insertDestination,
  insertTrip,
  insertUser,
  resetDb,
  testDatabaseUrl,
  testEnv,
  testPool,
} from '../test-utils/db';
import { MAX_EXPENSES_PER_TRIP } from '../validation/budget';

// WP-11: `Idempotency-Key` on POST expenses and POST activities (docs/design/mobile-ux-v2/WP-11-change-queue.md).
// A phone that lost the answer sends the same create again; with a key the second one creates nothing.

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const KEY = '3f2b8c1e-9a47-4d55-8b0c-1a2b3c4d5e6f';
const EXPENSE = { kind: 'actual', category: 'food', description: 'Ramen', amount_minor: 1500, currency: 'JPY', paid_on: '2026-03-02' };

async function world() {
  const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner', email_verified_at: new Date() });
  const other = await insertUser({ keycloak_id: 'other', email: 'other@example.com', name: 'other', email_verified_at: new Date() });
  const viewer = await insertUser({ keycloak_id: 'viewer', email: 'viewer@example.com', name: 'viewer', email_verified_at: new Date() });
  const trip = await insertTrip(owner.id);
  const trip2 = await insertTrip(owner.id);
  const dest = await insertDestination(trip.id);
  const day = await insertDay(dest.id);
  await insertActivity(day.id, { name: 'Existing', order_index: 0 });
  await testPool().query(
    `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by, accepted_at) VALUES ($1, $2, 'viewer', 'accepted', $3, now())`,
    [trip.id, viewer.id, owner.id],
  );
  return { owner, other, viewer, trip: trip.id, trip2: trip2.id, dest: dest.id, day: day.id };
}

type W = Awaited<ReturnType<typeof world>>;
const expensesUrl = (trip: number) => `/api/trips/${trip}/expenses`;
const activitiesUrl = (w: W) => `/api/trips/${w.trip}/destinations/${w.dest}/days/${w.day}/activities`;
const idem = (key: string = KEY) => ({ 'Idempotency-Key': key });

async function count(table: string, where = 'true'): Promise<number> {
  return Number((await testPool().query(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)).rows[0].n);
}

describe('POST expenses with an Idempotency-Key', () => {
  it('creates once; a repeat answers the first answer and creates nothing', async () => {
    const w = await world();
    const first = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    expect(first.status).toBe(201);
    const again = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await count('trip_expenses')).toBe(1);
  });

  it('marks the replay with Idempotent-Replayed and not the first answer', async () => {
    const w = await world();
    const { default: app } = await import('../index');
    const send = () =>
      app.request(expensesUrl(w.trip), { method: 'POST', headers: { 'x-test-sub': 'owner', 'Content-Type': 'application/json', ...idem() }, body: JSON.stringify(EXPENSE) }, testEnv());
    const first = await send();
    const again = await send();
    expect(first.headers.get('Idempotent-Replayed')).toBeNull();
    expect(again.headers.get('Idempotent-Replayed')).toBe('true');
  });

  it('a different key is a different expense', async () => {
    const w = await world();
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    const second = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem('another-key-0001') });
    expect(second.status).toBe(201);
    expect(await count('trip_expenses')).toBe(2);
  });

  it('without the header nothing changes: two identical requests make two expenses', async () => {
    const w = await world();
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE });
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE });
    expect(await count('trip_expenses')).toBe(2);
    expect(await count('idempotency_keys')).toBe(0);
  });

  it('the same key with another body is refused (422 idempotency_key_reused) and writes nothing', async () => {
    const w = await world();
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    const clash = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: { ...EXPENSE, amount_minor: 1600 }, headers: idem() });
    expect(clash.status).toBe(422);
    expect(clash.body['code']).toBe('idempotency_key_reused');
    expect(await count('trip_expenses')).toBe(1);
  });

  it('field order in the body does not change the request', async () => {
    const w = await world();
    const first = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    const reordered = Object.fromEntries(Object.entries(EXPENSE).reverse());
    const again = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: reordered, headers: idem() });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await count('trip_expenses')).toBe(1);
  });

  it('the same key on another trip is refused (the key belongs to the first request)', async () => {
    const w = await world();
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    const other = await call('POST', expensesUrl(w.trip2), { sub: 'owner', body: EXPENSE, headers: idem() });
    expect(other.status).toBe(422);
    expect(other.body['code']).toBe('idempotency_key_reused');
    expect(await count('trip_expenses')).toBe(1);
  });

  it('keys are per account: another account may use the same value', async () => {
    const w = await world();
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    // The other account does not own the trip: 404, and the key it sent claims nothing.
    const foreign = await call('POST', expensesUrl(w.trip), { sub: 'other', body: EXPENSE, headers: idem() });
    expect(foreign.status).toBe(404);
    expect(await count('idempotency_keys')).toBe(1);
    expect(await count('trip_expenses')).toBe(1);
  });

  it.each(['short', 'has space in it', 'x'.repeat(129), 'café-key-0001'])('a malformed key (%s) is a 400 and creates nothing', async (bad) => {
    const w = await world();
    const res = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: { 'Idempotency-Key': bad } });
    expect(res.status).toBe(400);
    expect(res.body['code']).toBe('invalid_idempotency_key');
    expect(await count('trip_expenses')).toBe(0);
  });

  it('a refused create is not remembered: the same key works once the body is fixed', async () => {
    const w = await world();
    const bad = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: { ...EXPENSE, transit_id: 999999 }, headers: idem() });
    expect(bad.status).toBe(422);
    expect(await count('idempotency_keys')).toBe(0);
    const good = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    expect(good.status).toBe(201);
    expect(await count('trip_expenses')).toBe(1);
  });

  it('a validation error (zod) never reaches the key table', async () => {
    const w = await world();
    const bad = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: { ...EXPENSE, amount_minor: -1 }, headers: idem() });
    expect(bad.status).toBe(422);
    expect(await count('idempotency_keys')).toBe(0);
  });

  it('a replay is still answered when the trip has since reached its limit', async () => {
    const w = await world();
    const first = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    await testPool().query(
      `INSERT INTO trip_expenses (trip_id, kind, category, description, amount_minor, currency)
       SELECT $1, 'actual', 'food', 'filler', 1, 'JPY' FROM generate_series(1, $2)`,
      [w.trip, MAX_EXPENSES_PER_TRIP],
    );
    const again = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    const fresh = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem('a-new-key-000001') });
    expect(fresh.status).toBe(422);
  });

  it('five identical requests at once create one expense and all answer 201', async () => {
    const w = await world();
    const all = await Promise.all(
      Array.from({ length: 5 }, () => call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() })),
    );
    expect(all.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    for (const r of all) expect(r.body).toEqual(all[0]!.body);
    expect(await count('trip_expenses')).toBe(1);
  });

  it('a key that expired is a new key: it creates again and the old row is replaced', async () => {
    const w = await world();
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    await testPool().query(`UPDATE idempotency_keys SET expires_at = now() - interval '1 minute'`);
    const again = await call('POST', expensesUrl(w.trip), { sub: 'owner', body: { ...EXPENSE, amount_minor: 2500 }, headers: idem() });
    expect(again.status).toBe(201);
    expect(await count('trip_expenses')).toBe(2);
    const { rows } = await testPool().query(`SELECT expires_at > now() + interval '6 days' AS fresh FROM idempotency_keys`);
    expect(rows).toEqual([{ fresh: true }]);
  });

  it('expired keys of other requests are swept by a later claim, live ones are kept', async () => {
    const w = await world();
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem('old-key-00000001') });
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem('live-key-0000001') });
    await testPool().query(`UPDATE idempotency_keys SET expires_at = now() - interval '1 day' WHERE key = 'old-key-00000001'`);
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem('third-key-000001') });
    const { rows } = await testPool().query(`SELECT key FROM idempotency_keys ORDER BY key`);
    expect(rows.map((r) => r.key)).toEqual(['live-key-0000001', 'third-key-000001']);
  });

  it('stores the key for 7 days', async () => {
    const w = await world();
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    const { rows } = await testPool().query(
      `SELECT expires_at - created_at AS ttl, status, response->'success' AS ok FROM idempotency_keys`,
    );
    expect(rows[0].ttl).toEqual({ days: 7 });
    expect(rows[0].status).toBe(201);
    expect(rows[0].ok).toBe(true);
  });
});

describe('POST activities with an Idempotency-Key', () => {
  const BODY = { name: 'Fushimi Inari', lat: 34.967, lng: 135.773, notes: 'Early', order_index: 5 };

  it('creates once; a repeat answers the first answer (same id) and creates nothing', async () => {
    const w = await world();
    const first = await call('POST', activitiesUrl(w), { sub: 'owner', body: BODY, headers: idem() });
    expect(first.status).toBe(201);
    const again = await call('POST', activitiesUrl(w), { sub: 'owner', body: BODY, headers: idem() });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await count('activities', `name = 'Fushimi Inari'`)).toBe(1);
  });

  it('a different body with the same key is refused and writes nothing', async () => {
    const w = await world();
    await call('POST', activitiesUrl(w), { sub: 'owner', body: BODY, headers: idem() });
    const clash = await call('POST', activitiesUrl(w), { sub: 'owner', body: { ...BODY, name: 'Kinkaku-ji' }, headers: idem() });
    expect(clash.status).toBe(422);
    expect(clash.body['code']).toBe('idempotency_key_reused');
    expect(await count('activities', `name = 'Kinkaku-ji'`)).toBe(0);
  });

  it('a viewer is refused before the key is looked at, and nothing is stored', async () => {
    const w = await world();
    const res = await call('POST', activitiesUrl(w), { sub: 'viewer', body: BODY, headers: idem() });
    expect(res.status).toBe(403);
    expect(await count('idempotency_keys')).toBe(0);
  });

  it('a replay is not answered to someone who lost access', async () => {
    const w = await world();
    await testPool().query(`DELETE FROM trip_collaborators WHERE user_id = $1`, [w.viewer.id]);
    await testPool().query(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by, accepted_at) VALUES ($1, $2, 'editor', 'accepted', $3, now())`,
      [w.trip, w.other.id, w.owner.id],
    );
    expect((await call('POST', activitiesUrl(w), { sub: 'other', body: BODY, headers: idem() })).status).toBe(201);
    await testPool().query(`DELETE FROM trip_collaborators WHERE user_id = $1`, [w.other.id]);
    const after = await call('POST', activitiesUrl(w), { sub: 'other', body: BODY, headers: idem() });
    expect(after.status).toBe(404);
  });

  it('a malformed key is a 400 and creates nothing', async () => {
    const w = await world();
    const res = await call('POST', activitiesUrl(w), { sub: 'owner', body: BODY, headers: { 'Idempotency-Key': 'nope' } });
    expect(res.status).toBe(400);
    expect(await count('activities', `name = 'Fushimi Inari'`)).toBe(0);
  });

  it('without the header two identical requests make two activities (as before)', async () => {
    const w = await world();
    await call('POST', activitiesUrl(w), { sub: 'owner', body: BODY });
    await call('POST', activitiesUrl(w), { sub: 'owner', body: BODY });
    expect(await count('activities', `name = 'Fushimi Inari'`)).toBe(2);
  });
});

describe('POST destinations and days with an Idempotency-Key (FP-03)', () => {
  // The trip editor retries a create whose answer was lost; the key it made when the change was queued rides along.
  const DEST = { city_name: 'Nara', country: 'Japan', start_date: '2026-03-10', end_date: '2026-03-11' };
  const DAY = { date: '2026-03-12', label: 'Extra day' };
  const destUrl = (w: W) => `/api/trips/${w.trip}/destinations`;
  const dayUrl = (w: W) => `/api/trips/${w.trip}/destinations/${w.dest}/days`;

  it('a repeated destination create answers the first answer and creates nothing', async () => {
    const w = await world();
    const first = await call('POST', destUrl(w), { sub: 'owner', body: DEST, headers: idem() });
    expect(first.status).toBe(201);
    const again = await call('POST', destUrl(w), { sub: 'owner', body: DEST, headers: idem() });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await count('destinations', `city_name = 'Nara'`)).toBe(1);
  });

  it('a repeated day create answers the first answer and creates nothing', async () => {
    const w = await world();
    const first = await call('POST', dayUrl(w), { sub: 'owner', body: DAY, headers: idem() });
    expect(first.status).toBe(201);
    const again = await call('POST', dayUrl(w), { sub: 'owner', body: DAY, headers: idem() });
    expect(again.body).toEqual(first.body);
    expect(await count('days', `label = 'Extra day'`)).toBe(1);
  });

  it('a viewer is refused before the key is looked at, and nothing is stored', async () => {
    const w = await world();
    expect((await call('POST', destUrl(w), { sub: 'viewer', body: DEST, headers: idem() })).status).toBe(403);
    expect((await call('POST', dayUrl(w), { sub: 'viewer', body: DAY, headers: idem() })).status).toBe(403);
    expect(await count('idempotency_keys')).toBe(0);
  });

  it('a malformed key is a 400 and creates nothing', async () => {
    const w = await world();
    const bad = { 'Idempotency-Key': 'nope' };
    expect((await call('POST', destUrl(w), { sub: 'owner', body: DEST, headers: bad })).status).toBe(400);
    expect((await call('POST', dayUrl(w), { sub: 'owner', body: DAY, headers: bad })).status).toBe(400);
    expect(await count('destinations', `city_name = 'Nara'`)).toBe(0);
    expect(await count('days', `label = 'Extra day'`)).toBe(0);
  });

  it('without the header two identical requests make two (as before)', async () => {
    const w = await world();
    await call('POST', dayUrl(w), { sub: 'owner', body: DAY });
    await call('POST', dayUrl(w), { sub: 'owner', body: DAY });
    expect(await count('days', `label = 'Extra day'`)).toBe(2);
  });
});

describe('without transactions (the Neon HTTP driver)', () => {
  /** The same database, but reporting a Neon-style `$client` function so the claim-then-fill path runs. */
  function httpStyleDb(): Db {
    const real = createDb(testDatabaseUrl(), 'pg');
    return new Proxy(real, { get: (target, prop) => (prop === '$client' ? () => undefined : Reflect.get(target, prop)) }) as Db;
  }
  const HASH = 'a'.repeat(64);

  it('claims, creates, stores, and replays, and never opens a transaction', async () => {
    const w = await world();
    const db = httpStyleDb();
    const transaction = vi.spyOn(db as unknown as { transaction: () => unknown }, 'transaction');
    let runs = 0;
    const create = async () => {
      runs++;
      return { status: 201, body: { success: true, data: { n: runs } } };
    };
    const first = await runIdempotent(db, w.owner.id, KEY, HASH, create);
    const again = await runIdempotent(db, w.owner.id, KEY, HASH, create);
    expect(first).toMatchObject({ kind: 'done', replayed: false });
    expect(again).toMatchObject({ kind: 'done', replayed: true, response: { status: 201, body: { success: true, data: { n: 1 } } } });
    expect(runs).toBe(1);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('a repeat while the first is still running is in_progress, a different request is a mismatch', async () => {
    const w = await world();
    const db = httpStyleDb();
    await testPool().query(`INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)`, [w.owner.id, KEY, HASH]);
    const create = vi.fn();
    expect(await runIdempotent(db, w.owner.id, KEY, HASH, create)).toEqual({ kind: 'in_progress' });
    expect(await runIdempotent(db, w.owner.id, KEY, 'b'.repeat(64), create)).toEqual({ kind: 'mismatch' });
    expect(create).not.toHaveBeenCalled();
  });

  it('a create that throws releases the key, so the retry runs it again', async () => {
    const w = await world();
    const db = httpStyleDb();
    await expect(runIdempotent(db, w.owner.id, KEY, HASH, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await count('idempotency_keys')).toBe(0);
    const ok = await runIdempotent(db, w.owner.id, KEY, HASH, async () => ({ status: 201, body: { success: true } }));
    expect(ok).toMatchObject({ kind: 'done', replayed: false });
  });

  it('a refused create (422) is sent but not kept', async () => {
    const w = await world();
    const db = httpStyleDb();
    const refused = await runIdempotent(db, w.owner.id, KEY, HASH, async () => ({ status: 422, body: { success: false } }));
    expect(refused).toMatchObject({ kind: 'done', response: { status: 422 } });
    expect(await count('idempotency_keys')).toBe(0);
  });
});

describe('with transactions', () => {
  it('a create that throws leaves no key behind', async () => {
    const w = await world();
    const db = createDb(testDatabaseUrl(), 'pg');
    await expect(runIdempotent(db, w.owner.id, KEY, 'c'.repeat(64), async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await count('idempotency_keys')).toBe(0);
  });
});

describe('account deletion', () => {
  it('erases the stored answers with the rest of the account data', async () => {
    const w = await world();
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    expect(await count('idempotency_keys')).toBe(1);
    const db = createDb(testDatabaseUrl(), 'pg');
    await fenceAccount(db, w.owner.id);
    await eraseAccountData(testEnv(), db, { id: w.owner.id, keycloak_id: 'owner' });
    expect(await count('idempotency_keys')).toBe(0);
  });

  it('is removed with the user row (cascade)', async () => {
    const w = await world();
    await call('POST', expensesUrl(w.trip), { sub: 'owner', body: EXPENSE, headers: idem() });
    await testPool().query(`DELETE FROM users WHERE id = $1`, [w.owner.id]);
    expect(await count('idempotency_keys')).toBe(0);
  });
});
