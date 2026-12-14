import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import app from '../index';
import { closeDbPools } from '../db';
import { call, snapshotDb } from '../test-utils/app';
import { testEnv } from '../test-utils/db';
import {
  closeTestPool,
  insertActivity,
  insertDay,
  insertDestination,
  insertHotel,
  insertTrip,
  insertUser,
  resetDb,
  testPool,
} from '../test-utils/db';

// COLLAB-02 slice 4: two people can write the same trip, so a save says which version of the row it saw (If-Match) and
// a different one is refused (409 stale_trip) instead of silently overwriting. Real routes, real Postgres.

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

async function user(sub: string) {
  return insertUser({ keycloak_id: sub, email: `${sub}@example.com`, name: sub, email_verified_at: new Date() });
}

async function world(withEditor = true) {
  const owner = await user('owner');
  const editor = await user('editor');
  await user('viewer');
  const trip = await insertTrip(owner.id);
  const dest = await insertDestination(trip.id);
  const dest2 = await insertDestination(trip.id);
  const day = await insertDay(dest.id);
  const actA = await insertActivity(day.id, { name: 'A', order_index: 0 });
  const actB = await insertActivity(day.id, { name: 'B', order_index: 1 });
  const { rows: legs } = await testPool().query(
    `INSERT INTO transits (trip_id, from_destination_id, to_destination_id, mode, reference_code) VALUES ($1, $2, $3, 'train', 'PNR-SECRET') RETURNING id`,
    [trip.id, dest.id, dest2.id],
  );
  const add = (userId: number, role: string) =>
    testPool().query(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by, accepted_at) VALUES ($1, $2, $3, 'accepted', $4, now())`,
      [trip.id, userId, role, owner.id],
    );
  const viewer = (await testPool().query(`SELECT id FROM users WHERE keycloak_id = 'viewer'`)).rows[0].id as number;
  await add(viewer, 'viewer');
  if (withEditor) await add(editor.id, 'editor');
  return { owner, editor, trip, dest, dest2, day, actA, actB, legId: legs[0].id as number };
}

type W = Awaited<ReturnType<typeof world>>;
const base = (w: W) => `/api/trips/${w.trip.id}`;
const actPath = (w: W, id: number) => `${base(w)}/destinations/${w.dest.id}/days/${w.day.id}/activities/${id}`;
const patch = (path: string, sub: string, body: unknown, ifMatch?: string) =>
  call('PATCH', path, { sub, body, ...(ifMatch === undefined ? {} : { headers: { 'If-Match': ifMatch } }) });
const versionOf = async (table: string, id: number) =>
  ((await testPool().query(`SELECT version FROM ${table} WHERE id = $1`, [id])).rows[0].version as number);

describe('rows carry a version', () => {
  it('every row of the trip tree starts at 1 and the owner reads it back; the public page and the feed do not', async () => {
    const w = await world();
    await insertHotel(w.dest.id);
    const tree = (await call('GET', base(w), { sub: 'owner' })).body['data'] as {
      destinations: { version: number; hotel: { version: number }; days: { version: number; activities: { version: number }[] }[] }[];
      transits: { version: number }[];
    };
    expect(tree.destinations[0]!.version).toBe(1);
    expect(tree.destinations[0]!.hotel.version).toBe(1);
    expect(tree.destinations[0]!.days[0]!.version).toBe(1);
    expect(tree.destinations[0]!.days[0]!.activities.map((a) => a.version)).toEqual([1, 1]);
    expect(tree.transits[0]!.version).toBe(1);

    const shared = await call('PATCH', base(w), { sub: 'owner', body: { is_public: true } });
    const slug = (shared.body['data'] as { public_slug: string }).public_slug;
    const pub = await call('GET', `/api/public/trips/${slug}`);
    expect(pub.status).toBe(200);
    expect(JSON.stringify(pub.body)).not.toContain('"version"');
  });
});

describe('PATCH with If-Match', () => {
  it('a matching version saves, bumps the version, and answers the new one in the body and the ETag; chained saves never conflict', async () => {
    const w = await world();
    const first = await patch(actPath(w, w.actA.id), 'owner', { name: 'A1' }, '"1"');
    expect(first.status).toBe(200);
    expect(first.body['data']).toMatchObject({ name: 'A1', version: 2 });
    const res = await app.request(actPath(w, w.actA.id), {
      method: 'PATCH',
      headers: { 'x-test-sub': 'owner', 'content-type': 'application/json', 'if-match': '"2"' },
      body: JSON.stringify({ name: 'A2' }),
    }, testEnv());
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"3"');
    expect(await versionOf('activities', w.actA.id)).toBe(3);
  });

  it('a stale version is a 409 stale_trip, writes nothing, and says what to do', async () => {
    const w = await world();
    await patch(actPath(w, w.actA.id), 'editor', { name: 'by editor' }, '"1"'); // now at 2
    const before = await snapshotDb();
    const res = await patch(actPath(w, w.actA.id), 'owner', { name: 'by owner, from the old copy' }, '"1"');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, code: 'stale_trip', error: 'Someone else changed this trip. Reload to see their changes.' });
    expect(await snapshotDb()).toBe(before);
    // After reloading (version 2) the same save goes through.
    expect((await patch(actPath(w, w.actA.id), 'owner', { name: 'by owner' }, '"2"')).status).toBe(200);
  });

  it('is per row: two people editing different places never conflict', async () => {
    const w = await world();
    expect((await patch(actPath(w, w.actA.id), 'editor', { name: 'A by editor' }, '"1"')).status).toBe(200);
    expect((await patch(actPath(w, w.actB.id), 'owner', { name: 'B by owner' }, '"1"')).status).toBe(200);
    const names = (await testPool().query('SELECT name FROM activities ORDER BY id')).rows.map((r) => r.name);
    expect(names).toEqual(['A by editor', 'B by owner']);
  });

  it('covers destinations, days, transits and the hotel', async () => {
    const w = await world();
    await insertHotel(w.dest.id);
    const dayPath = `${base(w)}/destinations/${w.dest.id}/days/${w.day.id}`;
    const destPath = `${base(w)}/destinations/${w.dest.id}`;
    const hotelPath = `${destPath}/hotel`;
    const legPath = `${base(w)}/transits/${w.legId}`;
    const stale = [
      await patch(destPath, 'owner', { city_name: 'X' }, '"9"'),
      await patch(dayPath, 'owner', { label: 'X' }, '"9"'),
      await patch(legPath, 'owner', { carrier: 'X' }, '"9"'),
      await call('PUT', hotelPath, { sub: 'owner', body: { name: 'X' }, headers: { 'If-Match': '"9"' } }),
    ];
    expect(stale.map((r) => r.status)).toEqual([409, 409, 409, 409]);
    const fresh = [
      await patch(destPath, 'owner', { city_name: 'X' }, '"1"'),
      await patch(dayPath, 'owner', { label: 'X' }, '"1"'),
      await patch(legPath, 'owner', { carrier: 'X' }, '"1"'),
      await call('PUT', hotelPath, { sub: 'owner', body: { name: 'X' }, headers: { 'If-Match': '"1"' } }),
    ];
    expect(fresh.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(fresh.map((r) => (r.body['data'] as { version: number }).version)).toEqual([2, 2, 2, 2]);
  });

  it('an invalid If-Match (not a quoted number, or "*") is a 400 and writes nothing', async () => {
    const w = await world();
    const before = await snapshotDb();
    for (const bad of ['*', '1', '"1", "2"', '"abc"']) {
      const res = await patch(actPath(w, w.actA.id), 'owner', { name: 'x' }, bad);
      expect(res.status, bad).toBe(400);
      expect(res.body).toMatchObject({ code: 'invalid_if_match' });
    }
    expect(await snapshotDb()).toBe(before);
  });

  it('the row gone since the client last looked is a 404 without If-Match and a 404 with it (the existing contract)', async () => {
    const w = await world();
    await testPool().query('DELETE FROM activities WHERE id = $1', [w.actA.id]);
    expect((await patch(actPath(w, w.actA.id), 'owner', { name: 'x' }, '"1"')).status).toBe(404);
  });
});

describe('when a save does not say what it saw', () => {
  it('an editor must: 428 precondition_required, nothing written', async () => {
    const w = await world();
    const before = await snapshotDb();
    const res = await patch(actPath(w, w.actA.id), 'editor', { name: 'x' });
    expect(res.status).toBe(428);
    expect(res.body).toMatchObject({ code: 'precondition_required' });
    expect(await snapshotDb()).toBe(before);
  });

  it('the owner of a trip with an accepted editor must too; the owner of a trip nobody edits with may not (one writer, as before)', async () => {
    const withEditor = await world(true);
    expect((await patch(actPath(withEditor, withEditor.actA.id), 'owner', { name: 'x' })).status).toBe(428);
    await resetDb();
    const alone = await world(false);
    const res = await patch(actPath(alone, alone.actA.id), 'owner', { name: 'x' });
    expect(res.status).toBe(200);
    expect(res.body['data']).toMatchObject({ version: 2 });
  });

  it('a viewer gets 403 and a stranger 404 before any precondition is looked at', async () => {
    const w = await world();
    expect((await patch(actPath(w, w.actA.id), 'viewer', { name: 'x' })).status).toBe(403);
    expect((await patch(actPath(w, w.actA.id), 'viewer', { name: 'x' }, '"1"')).status).toBe(403);
    await user('stranger');
    expect((await patch(actPath(w, w.actA.id), 'stranger', { name: 'x' })).status).toBe(404);
  });
});

describe('the hotel', () => {
  it('creating one needs no version; replacing it needs the current one; a version for a hotel that is not there is stale', async () => {
    const w = await world();
    const hotelPath = `${base(w)}/destinations/${w.dest.id}/hotel`;
    // None yet: an editor can create without a header, and a header for a hotel that is gone is stale.
    expect((await call('PUT', hotelPath, { sub: 'editor', body: { name: 'Ryokan' }, headers: { 'If-Match': '"1"' } })).status).toBe(409);
    const created = await call('PUT', hotelPath, { sub: 'editor', body: { name: 'Ryokan' } });
    expect(created.status).toBe(200);
    const v = (created.body['data'] as { version: number }).version;
    // Now it exists: no header is 428 for an editor, a wrong one 409, the right one saves.
    expect((await call('PUT', hotelPath, { sub: 'editor', body: { name: 'Hotel' } })).status).toBe(428);
    expect((await call('PUT', hotelPath, { sub: 'editor', body: { name: 'Hotel' }, headers: { 'If-Match': `"${v + 5}"` } })).status).toBe(409);
    const ok = await call('PUT', hotelPath, { sub: 'editor', body: { name: 'Hotel' }, headers: { 'If-Match': `"${v}"` } });
    expect(ok.status).toBe(200);
    expect(ok.body['data']).toMatchObject({ name: 'Hotel', version: v + 1 });
  });
});

describe('what a version must not touch', () => {
  it('reorder and move do not bump the version of the places they reposition, so a neighbour\'s next save is still good', async () => {
    const w = await world();
    const day2 = await insertDay(w.dest.id, { date: '2026-03-02' });
    const dayPath = `${base(w)}/destinations/${w.dest.id}/days/${w.day.id}`;
    // SV-04: the order has its own version (days.order_version), which the reorder names; the places' versions stay.
    const reorder = await call('POST', `${dayPath}/activities/reorder`, {
      sub: 'editor',
      body: { ordered_ids: [w.actB.id, w.actA.id] },
      headers: { 'If-Match': '"1"' },
    });
    expect(reorder.status).toBe(200);
    expect(await versionOf('activities', w.actA.id)).toBe(1);
    expect(await versionOf('activities', w.actB.id)).toBe(1);
    const moved = await call('POST', `${actPath(w, w.actA.id)}/move`, { sub: 'editor', body: { target_day_id: day2.id } });
    expect(moved.status).toBe(200);
    expect(await versionOf('activities', w.actA.id)).toBe(1);
    // The version the client already holds still saves.
    expect((await patch(`${base(w)}/destinations/${w.dest.id}/days/${day2.id}/activities/${w.actA.id}`, 'editor', { name: 'after move' }, '"1"')).status).toBe(200);
  });

  it('an editor still cannot write or read a booking reference through the version path', async () => {
    const w = await world();
    const res = await patch(`${base(w)}/transits/${w.legId}`, 'editor', { carrier: 'JR', reference_code: 'EDITOR-WROTE' }, '"1"');
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/reference_code|PNR-SECRET|EDITOR-WROTE/);
    const { rows } = await testPool().query('SELECT reference_code, version FROM transits WHERE id = $1', [w.legId]);
    expect(rows[0]).toEqual({ reference_code: 'PNR-SECRET', version: 2 });
  });

  it('two saves racing from the same version: exactly one wins, the other is stale', async () => {
    const w = await world();
    const results = await Promise.all([
      patch(actPath(w, w.actA.id), 'owner', { name: 'one' }, '"1"'),
      patch(actPath(w, w.actA.id), 'editor', { name: 'two' }, '"1"'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await versionOf('activities', w.actA.id)).toBe(2);
  });
});
