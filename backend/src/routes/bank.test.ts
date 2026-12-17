import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));
vi.mock('../auth/otp-email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/otp-email')>()),
  deliverEmail: async () => {},
}));

import { closeDbPools } from '../db';
import { call, snapshotDb } from '../test-utils/app';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import {
  closeTestPool,
  insertActivity,
  insertBankPlace,
  insertDay,
  insertDestination,
  insertTrip,
  insertUser,
  resetDb,
  testPool,
} from '../test-utils/db';
import { TRIP_QUOTAS } from '../db/queries/trip-quotas';

// The place bank (0039, docs/design/PLACE-BANK.md): ideas of a trip without a day. The role x action matrix
// (collaboration-matrix.test.ts) and the If-Match contract (precondition-contract.test.ts) cover every role and header;
// this file covers what the bank itself does: the atomic schedule, its slot, its quotas, its replay, and where an idea
// shows and where it never does.

beforeEach(async () => {
  await resetDb();
  __resetRateLimitsForTests();
  __setRateLimitingEnabledForTests(false);
});
afterEach(() => __setRateLimitingEnabledForTests(false));
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const person = (sub: string) => insertUser({ keycloak_id: sub, email: `${sub}@example.com`, name: sub, email_verified_at: new Date() });
const q = async (sql: string, params: unknown[] = []) => (await testPool().query(sql, params)).rows;

async function setup(opts: { editor?: boolean } = {}) {
  const owner = await person('owner');
  const editor = await person('editor');
  const viewer = await person('viewer');
  await person('stranger');
  const trip = await insertTrip(owner.id, { name: 'Kyoto' });
  if (opts.editor !== false) {
    await q(`INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by, accepted_at) VALUES ($1, $2, 'editor', 'accepted', $3, now())`, [trip.id, editor.id, owner.id]);
  }
  await q(`INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by, accepted_at) VALUES ($1, $2, 'viewer', 'accepted', $3, now())`, [trip.id, viewer.id, owner.id]);
  const dest = await insertDestination(trip.id, { city_name: 'Kyoto' });
  const day = await insertDay(dest.id, { date: '2026-03-01' });
  const day2 = await insertDay(dest.id, { date: '2026-03-02', order_index: 1 });
  return { owner, editor, viewer, trip, dest, day, day2 };
}

const T = (id: number) => `/api/trips/${id}`;

describe('adding and reading ideas', () => {
  it('an editor adds an idea; GET /trips/:id carries it as `bank` for every member, and GET /bank lists it', async () => {
    const s = await setup();
    const res = await call('POST', `${T(s.trip.id)}/bank`, { sub: 'editor', body: { name: 'Nanzen-ji', lat: 35.011, lng: 135.794, notes: 'Aqueduct', maps_url: 'https://maps.google.com/?q=Nanzen-ji' } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const idea = res.body['data'] as { id: number; version: number; name: string; lat: string };
    expect(idea).toMatchObject({ name: 'Nanzen-ji', version: 1, lat: '35.0110000' });
    expect(res.headers.get('location')).toBe(`/api/trips/${s.trip.id}/bank/${idea.id}`);

    for (const sub of ['owner', 'editor', 'viewer']) {
      const trip = await call('GET', T(s.trip.id), { sub });
      expect((trip.body['data'] as { bank: Array<{ id: number }> }).bank.map((b) => b.id)).toEqual([idea.id]);
      const list = await call('GET', `${T(s.trip.id)}/bank`, { sub });
      expect((list.body['data'] as Array<{ name: string }>).map((b) => b.name)).toEqual(['Nanzen-ji']);
    }
  });

  it('a viewer cannot add (403 insufficient_role) and a stranger gets the 404 of a missing trip; nothing is written', async () => {
    const s = await setup();
    const before = await snapshotDb();
    const viewer = await call('POST', `${T(s.trip.id)}/bank`, { sub: 'viewer', body: { name: 'x' } });
    expect(viewer.status).toBe(403);
    expect(viewer.body).toMatchObject({ code: 'insufficient_role', role: 'viewer' });
    const stranger = await call('POST', `${T(s.trip.id)}/bank`, { sub: 'stranger', body: { name: 'x' } });
    const missing = await call('POST', `${T(999_999)}/bank`, { sub: 'stranger', body: { name: 'x' } });
    expect(stranger.status).toBe(404);
    expect(stranger.body).toEqual(missing.body);
    expect(await snapshotDb()).toBe(before);
  });

  it.each([
    ['an empty name', { name: '' }],
    ['a name of 256 characters', { name: 'x'.repeat(256) }],
    ['notes past 5000 characters', { name: 'a', notes: 'x'.repeat(5001) }],
    ['a Maps link past 2048 characters', { name: 'a', maps_url: `https://example.com/${'x'.repeat(2040)}` }],
    ['a latitude out of range', { name: 'a', lat: 91 }],
  ])('refuses %s with 422, nothing written', async (_label, body) => {
    const s = await setup();
    const res = await call('POST', `${T(s.trip.id)}/bank`, { sub: 'owner', body });
    expect(res.status).toBe(422);
    expect(await q('SELECT count(*)::int AS n FROM bank_places')).toEqual([{ n: 0 }]);
  });

  it(`at most ${TRIP_QUOTAS.bank_places} ideas per trip: the next one is 422 trip_quota_exceeded`, async () => {
    const s = await setup();
    await q(`INSERT INTO bank_places (trip_id, name) SELECT $1, 'I' || g FROM generate_series(1, $2::int) g`, [s.trip.id, TRIP_QUOTAS.bank_places - 1]);
    expect((await call('POST', `${T(s.trip.id)}/bank`, { sub: 'owner', body: { name: 'last' } })).status).toBe(201);
    const refused = await call('POST', `${T(s.trip.id)}/bank`, { sub: 'editor', body: { name: 'one more' } });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: 'trip_quota_exceeded', resource: 'bank_places', maximum: TRIP_QUOTAS.bank_places });
    expect(await q('SELECT count(*)::int AS n FROM bank_places WHERE trip_id = $1', [s.trip.id])).toEqual([{ n: TRIP_QUOTAS.bank_places }]);
  });

  it('the same Idempotency-Key twice adds one idea and answers the first answer', async () => {
    const s = await setup();
    const headers = { 'Idempotency-Key': 'bank-create-0001' };
    const a = await call('POST', `${T(s.trip.id)}/bank`, { sub: 'owner', body: { name: 'Gion' }, headers });
    const b = await call('POST', `${T(s.trip.id)}/bank`, { sub: 'owner', body: { name: 'Gion' }, headers });
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body).toEqual(a.body);
    expect(b.headers.get('idempotent-replayed')).toBe('true');
    expect(await q('SELECT count(*)::int AS n FROM bank_places')).toEqual([{ n: 1 }]);
  });
});

describe('giving an idea a day (POST /bank/:id/schedule)', () => {
  it('the idea leaves the bank and becomes the last place of the day, with its fields and its author', async () => {
    const s = await setup();
    await insertActivity(s.day.id, { name: 'Kiyomizu', order_index: 0 });
    const idea = await insertBankPlace(s.trip.id, { name: 'Gion', lat: '35.0037', lng: '135.7788', notes: 'Evening', maps_url: 'https://maps.google.com/?q=Gion' });
    const res = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, { sub: 'editor', body: { day_id: s.day.id }, headers: { 'If-Match': '"1"' } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const act = res.body['data'] as { id: number; day_id: number; name: string; order_index: number; notes: string; version: number };
    expect(act).toMatchObject({ day_id: s.day.id, name: 'Gion', order_index: 1, notes: 'Evening', version: 1 });
    expect(await q('SELECT count(*)::int AS n FROM bank_places')).toEqual([{ n: 0 }]);
    expect(await q('SELECT name, lat::text, maps_url FROM activities WHERE id = $1', [act.id])).toEqual([{ name: 'Gion', lat: '35.0037000', maps_url: 'https://maps.google.com/?q=Gion' }]);
    expect(await q('SELECT user_id FROM activity_authors WHERE activity_id = $1', [act.id])).toEqual([{ user_id: s.editor.id }]);
  });

  it('`index` puts it at that slot and numbers the day again, keeping the order of the others', async () => {
    const s = await setup();
    const a = await insertActivity(s.day.id, { name: 'A', order_index: 0 });
    const b = await insertActivity(s.day.id, { name: 'B', order_index: 5 });
    const idea = await insertBankPlace(s.trip.id, { name: 'New' });
    const res = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, { sub: 'owner', body: { day_id: s.day.id, index: 1 }, headers: { 'If-Match': '"1"' } });
    expect(res.status).toBe(200);
    const id = (res.body['data'] as { id: number }).id;
    expect(await q('SELECT id, order_index FROM activities WHERE day_id = $1 ORDER BY order_index', [s.day.id])).toEqual([
      { id: a.id, order_index: 0 }, { id, order_index: 1 }, { id: b.id, order_index: 2 },
    ]);
  });

  it('a day of another trip is refused (404) and the idea stays in the bank', async () => {
    const s = await setup();
    const other = await insertTrip(s.owner.id);
    const otherDay = await insertDay((await insertDestination(other.id)).id);
    const idea = await insertBankPlace(s.trip.id);
    const before = await snapshotDb();
    const res = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, { sub: 'owner', body: { day_id: otherDay.id }, headers: { 'If-Match': '"1"' } });
    expect(res.status).toBe(404);
    expect(await snapshotDb()).toBe(before);
  });

  it('an idea of another trip is the 404 of an idea that does not exist', async () => {
    const s = await setup();
    const other = await insertTrip(s.owner.id);
    const idea = await insertBankPlace(other.id);
    const res = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, { sub: 'owner', body: { day_id: s.day.id }, headers: { 'If-Match': '"1"' } });
    expect(res.status).toBe(404);
    expect(await q('SELECT count(*)::int AS n FROM bank_places')).toEqual([{ n: 1 }]);
  });

  it('a trip full of places refuses it (422 trip_quota_exceeded) and the idea stays in the bank', async () => {
    const s = await setup();
    await q(`INSERT INTO activities (day_id, name) SELECT $1, 'A' || g FROM generate_series(1, $2::int) g`, [s.day.id, TRIP_QUOTAS.activities]);
    const idea = await insertBankPlace(s.trip.id);
    const res = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, { sub: 'owner', body: { day_id: s.day2.id }, headers: { 'If-Match': '"1"' } });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'trip_quota_exceeded', resource: 'activities' });
    expect(await q('SELECT count(*)::int AS n FROM bank_places')).toEqual([{ n: 1 }]);
  });

  it('a stale If-Match is 409 stale_trip and nothing moves; a lone owner may send none', async () => {
    const s = await setup({ editor: false });
    const idea = await insertBankPlace(s.trip.id);
    await q('UPDATE bank_places SET version = 2 WHERE id = $1', [idea.id]);
    const before = await snapshotDb();
    const stale = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, { sub: 'owner', body: { day_id: s.day.id }, headers: { 'If-Match': '"1"' } });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'stale_trip' });
    expect(await snapshotDb()).toBe(before);
    const free = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, { sub: 'owner', body: { day_id: s.day.id } });
    expect(free.status).toBe(200);
  });

  it('the outbox resends with the same Idempotency-Key after a lost answer: the first answer comes back, one place exists', async () => {
    const s = await setup();
    const idea = await insertBankPlace(s.trip.id, { name: 'Gion' });
    const opts = { sub: 'editor', body: { day_id: s.day.id }, headers: { 'If-Match': '"1"', 'Idempotency-Key': 'bank-schedule-0001' } };
    const first = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, opts);
    const again = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, opts);
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(await q('SELECT count(*)::int AS n FROM activities WHERE day_id = $1', [s.day.id])).toEqual([{ n: 1 }]);
    // Without the key the idea is simply gone.
    const plain = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, { sub: 'editor', body: { day_id: s.day.id }, headers: { 'If-Match': '"1"' } });
    expect(plain.status).toBe(404);
  });

  it('refuses an index past the cap and a day id that is not a number (422)', async () => {
    const s = await setup();
    const idea = await insertBankPlace(s.trip.id);
    for (const body of [{ day_id: s.day.id, index: 2000 }, { day_id: 'x' }]) {
      const res = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, { sub: 'owner', body, headers: { 'If-Match': '"1"' } });
      expect(res.status).toBe(422);
    }
  });
});

describe('editing an idea (PATCH /bank/:id)', () => {
  it('an editor renames it and changes its notes at its version: the answer is the new version, also as ETag', async () => {
    const s = await setup();
    const idea = await insertBankPlace(s.trip.id, { name: 'Gion', notes: null });
    const res = await call('PATCH', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'editor', body: { name: 'Gion at night', notes: 'Lanterns' }, headers: { 'If-Match': '"1"' } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body['data']).toMatchObject({ id: idea.id, name: 'Gion at night', notes: 'Lanterns', version: 2 });
    expect(res.headers.get('etag')).toBe('"2"');
    expect(await q('SELECT name, notes, version FROM bank_places WHERE id = $1', [idea.id])).toEqual([{ name: 'Gion at night', notes: 'Lanterns', version: 2 }]);
  });

  it('a viewer cannot edit (403), a stranger gets the 404 of a missing trip, and nothing changes', async () => {
    const s = await setup();
    const idea = await insertBankPlace(s.trip.id, { name: 'Gion' });
    const before = await snapshotDb();
    const viewer = await call('PATCH', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'viewer', body: { name: 'x' }, headers: { 'If-Match': '"1"' } });
    expect(viewer.status).toBe(403);
    expect(viewer.body).toMatchObject({ code: 'insufficient_role' });
    const stranger = await call('PATCH', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'stranger', body: { name: 'x' }, headers: { 'If-Match': '"1"' } });
    expect(stranger.status).toBe(404);
    expect(await snapshotDb()).toBe(before);
  });

  it('If-Match: none with an editor on the trip is 428, a stale one is 409 stale_trip; nothing changes', async () => {
    const s = await setup();
    const idea = await insertBankPlace(s.trip.id, { name: 'Gion' });
    const before = await snapshotDb();
    const none = await call('PATCH', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'editor', body: { name: 'x' } });
    expect(none.status).toBe(428);
    const stale = await call('PATCH', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'editor', body: { name: 'x' }, headers: { 'If-Match': '"4"' } });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'stale_trip' });
    expect(await snapshotDb()).toBe(before);
  });

  it('an empty body and an empty name are 422', async () => {
    const s = await setup();
    const idea = await insertBankPlace(s.trip.id);
    for (const body of [{}, { name: '' }]) {
      const res = await call('PATCH', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'owner', body, headers: { 'If-Match': '"1"' } });
      expect(res.status).toBe(422);
    }
  });
});

describe('the city of an idea (0043)', () => {
  it('an idea can be added for a city of the trip, moved to the whole trip (null) and to another city', async () => {
    const s = await setup();
    const osaka = await insertDestination(s.trip.id, { city_name: 'Osaka', order_index: 1 });
    const res = await call('POST', `${T(s.trip.id)}/bank`, { sub: 'editor', body: { name: 'Gion', destination_id: s.dest.id } });
    expect(res.status).toBe(201);
    const idea = res.body['data'] as { id: number; destination_id: number | null };
    expect(idea.destination_id).toBe(s.dest.id);
    const whole = await call('PATCH', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'editor', body: { destination_id: null }, headers: { 'If-Match': '"1"' } });
    expect(whole.body['data']).toMatchObject({ destination_id: null, version: 2 });
    const moved = await call('PATCH', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'editor', body: { destination_id: osaka.id }, headers: { 'If-Match': '"2"' } });
    expect(moved.body['data']).toMatchObject({ destination_id: osaka.id, version: 3 });
    const trip = await call('GET', T(s.trip.id), { sub: 'viewer' });
    expect((trip.body['data'] as { bank: Array<{ destination_id: number | null }> }).bank).toMatchObject([{ destination_id: osaka.id }]);
  });

  it('a city of another trip is 422 stop_not_in_trip on add and on edit, nothing written', async () => {
    const s = await setup();
    const other = await insertTrip(s.owner.id);
    const foreign = await insertDestination(other.id);
    const idea = await insertBankPlace(s.trip.id);
    const before = await snapshotDb();
    const add = await call('POST', `${T(s.trip.id)}/bank`, { sub: 'owner', body: { name: 'x', destination_id: foreign.id } });
    const edit = await call('PATCH', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'owner', body: { destination_id: foreign.id }, headers: { 'If-Match': '"1"' } });
    for (const res of [add, edit]) {
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain('stop_not_in_trip');
    }
    expect(await snapshotDb()).toBe(before);
  });

  it('a city that goes away leaves its ideas in the bank for the whole trip', async () => {
    const s = await setup({ editor: false });
    const idea = await insertBankPlace(s.trip.id, { name: 'Gion', destination_id: s.dest.id });
    const res = await call('DELETE', `${T(s.trip.id)}/destinations/${s.dest.id}`, { sub: 'owner' });
    expect(res.status).toBe(200);
    expect(await q('SELECT id, destination_id FROM bank_places')).toEqual([{ id: idea.id, destination_id: null }]);
  });
});

describe('giving a place back to the bank (POST .../activities/:id/to-bank)', () => {
  const back = (s: Awaited<ReturnType<typeof setup>>, actId: number) => `${T(s.trip.id)}/destinations/${s.dest.id}/days/${s.day.id}/activities/${actId}/to-bank`;

  it('the place leaves the day and becomes an idea of its city, with its name, place, notes and link; nothing of the day goes', async () => {
    const s = await setup();
    const keep = await insertActivity(s.day.id, { name: 'Kiyomizu', order_index: 0 });
    const act = await insertActivity(s.day.id, { name: 'Gion', lat: '35.0037', lng: '135.7788', notes: 'Evening', maps_url: 'https://maps.google.com/?q=Gion', time: '19:00', order_index: 1 });
    const res = await call('POST', back(s, act.id), { sub: 'editor', headers: { 'If-Match': '"1"' } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body['data']).toMatchObject({ name: 'Gion', lat: '35.0037000', notes: 'Evening', maps_url: 'https://maps.google.com/?q=Gion', destination_id: s.dest.id, version: 1 });
    expect(await q('SELECT id FROM activities ORDER BY id')).toEqual([{ id: keep.id }]);
    expect(await q('SELECT name, destination_id FROM bank_places')).toEqual([{ name: 'Gion', destination_id: s.dest.id }]);
  });

  it('a viewer cannot (403) and a stranger gets a 404; nothing moves', async () => {
    const s = await setup();
    const act = await insertActivity(s.day.id, { name: 'Gion' });
    const before = await snapshotDb();
    const viewer = await call('POST', back(s, act.id), { sub: 'viewer', headers: { 'If-Match': '"1"' } });
    expect(viewer.status).toBe(403);
    expect(viewer.body).toMatchObject({ code: 'insufficient_role' });
    const stranger = await call('POST', back(s, act.id), { sub: 'stranger', headers: { 'If-Match': '"1"' } });
    expect(stranger.status).toBe(404);
    expect(await snapshotDb()).toBe(before);
  });

  it('If-Match is required with an editor (428) and a stale one is 409 stale_trip; nothing moves; a lone owner may send none', async () => {
    const s = await setup();
    const act = await insertActivity(s.day.id, { name: 'Gion' });
    const before = await snapshotDb();
    expect((await call('POST', back(s, act.id), { sub: 'editor' })).status).toBe(428);
    const stale = await call('POST', back(s, act.id), { sub: 'owner', headers: { 'If-Match': '"2"' } });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'stale_trip' });
    expect(await snapshotDb()).toBe(before);

    // A trip of the owner alone: no editor, no header needed.
    const trip2 = await insertTrip(s.owner.id);
    const dest2 = await insertDestination(trip2.id);
    const day2 = await insertDay(dest2.id);
    const act2 = await insertActivity(day2.id);
    const free = await call('POST', `${T(trip2.id)}/destinations/${dest2.id}/days/${day2.id}/activities/${act2.id}/to-bank`, { sub: 'owner' });
    expect(free.status).toBe(200);
  });

  it('a place of another day or city in the path is a 404, nothing moves', async () => {
    const s = await setup();
    const act = await insertActivity(s.day2.id);
    const before = await snapshotDb();
    const res = await call('POST', back(s, act.id), { sub: 'owner', headers: { 'If-Match': '"1"' } });
    expect(res.status).toBe(404);
    expect(await snapshotDb()).toBe(before);
  });

  it('a full bank refuses it (422 trip_quota_exceeded) and the place stays on its day', async () => {
    const s = await setup();
    await q(`INSERT INTO bank_places (trip_id, name) SELECT $1, 'I' || g FROM generate_series(1, $2::int) g`, [s.trip.id, TRIP_QUOTAS.bank_places]);
    const act = await insertActivity(s.day.id);
    const res = await call('POST', back(s, act.id), { sub: 'owner', headers: { 'If-Match': '"1"' } });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'trip_quota_exceeded', resource: 'bank_places' });
    expect(await q('SELECT count(*)::int AS n FROM activities WHERE id = $1', [act.id])).toEqual([{ n: 1 }]);
  });

  it('is atomic: when the idea cannot be written, the place is not deleted either', async () => {
    const s = await setup();
    const act = await insertActivity(s.day.id, { name: 'REFUSED-IN-BANK' });
    await q(`ALTER TABLE bank_places ADD CONSTRAINT bank_test_refuse CHECK (name <> 'REFUSED-IN-BANK')`);
    try {
      const before = await snapshotDb();
      const res = await call('POST', back(s, act.id), { sub: 'owner', headers: { 'If-Match': '"1"' } });
      expect(res.status).toBeGreaterThanOrEqual(400); // a database refusal (23514 is answered 400)
      expect(await snapshotDb()).toBe(before);
    } finally {
      await q('ALTER TABLE bank_places DROP CONSTRAINT bank_test_refuse');
    }
  });

  it('the outbox resends with the same Idempotency-Key after a lost answer: the first answer comes back, one idea exists', async () => {
    const s = await setup();
    const act = await insertActivity(s.day.id, { name: 'Gion' });
    const opts = { sub: 'editor', headers: { 'If-Match': '"1"', 'Idempotency-Key': 'to-bank-0001' } };
    const first = await call('POST', back(s, act.id), opts);
    const again = await call('POST', back(s, act.id), opts);
    expect(first.status).toBe(200);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(await q('SELECT count(*)::int AS n FROM bank_places')).toEqual([{ n: 1 }]);
    // Without the key the place is simply gone.
    expect((await call('POST', back(s, act.id), { sub: 'editor', headers: { 'If-Match': '"1"' } })).status).toBe(404);
  });

  it('schedule and back again round-trips the idea', async () => {
    const s = await setup();
    const idea = await insertBankPlace(s.trip.id, { name: 'Gion', notes: 'Evening' });
    const placed = await call('POST', `${T(s.trip.id)}/bank/${idea.id}/schedule`, { sub: 'owner', body: { day_id: s.day.id }, headers: { 'If-Match': '"1"' } });
    const actId = (placed.body['data'] as { id: number }).id;
    const res = await call('POST', back(s, actId), { sub: 'owner', headers: { 'If-Match': '"1"' } });
    expect(res.status).toBe(200);
    expect(await q('SELECT name, notes FROM bank_places')).toEqual([{ name: 'Gion', notes: 'Evening' }]);
    expect(await q('SELECT count(*)::int AS n FROM activities')).toEqual([{ n: 0 }]);
  });
});

describe('removing ideas', () => {
  it('an editor removes an idea at its version; another version is 409 and nothing is removed', async () => {
    const s = await setup();
    const idea = await insertBankPlace(s.trip.id);
    const stale = await call('DELETE', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'editor', headers: { 'If-Match': '"3"' } });
    expect(stale.status).toBe(409);
    const ok = await call('DELETE', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'editor', headers: { 'If-Match': '"1"' } });
    expect(ok.status).toBe(200);
    expect(await q('SELECT count(*)::int AS n FROM bank_places')).toEqual([{ n: 0 }]);
    // Again: gone is 404, not stale.
    const again = await call('DELETE', `${T(s.trip.id)}/bank/${idea.id}`, { sub: 'editor', headers: { 'If-Match': '"1"' } });
    expect(again.status).toBe(404);
  });

  it('the ideas go with their trip', async () => {
    const s = await setup({ editor: false });
    await insertBankPlace(s.trip.id);
    expect((await call('DELETE', T(s.trip.id), { sub: 'owner' })).status).toBe(200);
    expect(await q('SELECT count(*)::int AS n FROM bank_places')).toEqual([{ n: 0 }]);
  });
});

describe('where an idea never shows', () => {
  it('not on the public page, not in the trip list counts', async () => {
    const s = await setup({ editor: false });
    await insertBankPlace(s.trip.id, { name: 'SECRET-IDEA' });
    const shared = await call('PATCH', T(s.trip.id), { sub: 'owner', body: { is_public: true } });
    const slug = (shared.body['data'] as { public_slug: string }).public_slug;
    const pub = await call('GET', `/api/public/trips/${slug}`);
    expect(pub.status).toBe(200);
    expect(JSON.stringify(pub.body)).not.toMatch(/SECRET-IDEA|"bank"/);
    const list = await call('GET', '/api/trips', { sub: 'owner' });
    expect(JSON.stringify(list.body)).not.toContain('SECRET-IDEA');
    const mine = (list.body['data'] as Array<{ id: number; activity_count: number }>).find((t) => t.id === s.trip.id);
    expect(mine?.activity_count).toBe(0);
  });
});
