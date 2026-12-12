import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import {
  closeTestPool,
  insertActivity,
  insertDay,
  insertDestination,
  insertHotel,
  insertTrip,
  insertUser,
  resetDb,
  testDb,
  testPool,
} from '../test-utils/db';
import { deleteActivity, moveActivityToDay, reorderActivities, updateActivity } from '../db/queries/activities';
import { updateDay } from '../db/queries/days';
import { CONTENT_WRITER_COLLABORATOR_ROLES } from '../db/queries/write-guard';
import { COLLABORATOR_ROLES, can } from '../db/queries/access';

// Audit 2026-12-12, SV-02 / B1 / DB-03: a DELETE of trip content honours If-Match like a PATCH does, and the delete
// statement re-checks that the caller may still edit the trip, so a delete based on an old view or by someone whose
// access was just taken away removes nothing.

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

async function addCollaborator(tripId: number, ownerId: number, userId: number, role: 'viewer' | 'editor') {
  await testPool().query(
    `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by) VALUES ($1, $2, $3, 'accepted', $4)`,
    [tripId, userId, role, ownerId],
  );
}

async function setup(withEditor: boolean) {
  const owner = await person('owner');
  const editor = await person('editor');
  const trip = await insertTrip(owner.id);
  if (withEditor) await addCollaborator(trip.id, owner.id, editor.id, 'editor');
  const dest = await insertDestination(trip.id);
  const hotel = await insertHotel(dest.id);
  const day = await insertDay(dest.id);
  const act = await insertActivity(day.id);
  return { owner, editor, trip, dest, hotel, day, act };
}

const count = async (table: string, id: number) =>
  Number((await testPool().query(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id])).rows[0].n);

describe('DELETE of trip content with If-Match (SV-02)', () => {
  it('a stale If-Match on an activity gives 409 and the activity stays', async () => {
    const s = await setup(true);
    await testPool().query(`UPDATE activities SET version = version + 1 WHERE id = $1`, [s.act.id]);
    const res = await call('DELETE', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days/${s.day.id}/activities/${s.act.id}`, {
      sub: 'editor',
      headers: { 'If-Match': '"1"' },
    });
    expect(res.status).toBe(409);
    expect(await count('activities', s.act.id)).toBe(1);
  });

  it('an editor without If-Match gets 428 and nothing is deleted', async () => {
    const s = await setup(true);
    const res = await call('DELETE', `/api/trips/${s.trip.id}/destinations/${s.dest.id}`, { sub: 'editor' });
    expect(res.status).toBe(428);
    expect(await count('destinations', s.dest.id)).toBe(1);
  });

  it('the owner of a trip with an editor needs If-Match on a day delete too', async () => {
    const s = await setup(true);
    const res = await call('DELETE', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days/${s.day.id}`, { sub: 'owner' });
    expect(res.status).toBe(428);
    expect(await count('days', s.day.id)).toBe(1);
  });

  it('the matching version deletes the hotel', async () => {
    const s = await setup(true);
    const res = await call('DELETE', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/hotel`, {
      sub: 'editor',
      headers: { 'If-Match': `"${s.hotel.version}"` },
    });
    expect(res.status).toBe(200);
    expect(await count('hotels', s.hotel.id)).toBe(0);
  });

  it('an owner working alone still deletes without the header', async () => {
    const s = await setup(false);
    const res = await call('DELETE', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days/${s.day.id}/activities/${s.act.id}`, {
      sub: 'owner',
    });
    expect(res.status).toBe(200);
    expect(await count('activities', s.act.id)).toBe(0);
  });

  it('a malformed If-Match gives 400', async () => {
    const s = await setup(true);
    const res = await call('DELETE', `/api/trips/${s.trip.id}/destinations/${s.dest.id}`, {
      sub: 'editor',
      headers: { 'If-Match': 'W/"abc"' },
    });
    expect(res.status).toBe(400);
    expect(await count('destinations', s.dest.id)).toBe(1);
  });
});

describe('the delete statement re-checks the permission (DB-03)', () => {
  it('an editor removed between the role check and the delete removes nothing', async () => {
    const s = await setup(true);
    await testPool().query(`DELETE FROM trip_collaborators WHERE user_id = $1`, [s.editor.id]);
    const deleted = await deleteActivity(testDb(), s.act.id, { writer: { tripId: s.trip.id, userId: s.editor.id } });
    expect(deleted).toBe(false);
    expect(await count('activities', s.act.id)).toBe(1);
  });

  it('an editor turned viewer removes nothing either', async () => {
    const s = await setup(true);
    await testPool().query(`UPDATE trip_collaborators SET role = 'viewer' WHERE user_id = $1`, [s.editor.id]);
    expect(await deleteActivity(testDb(), s.act.id, { writer: { tripId: s.trip.id, userId: s.editor.id } })).toBe(false);
    expect(await count('activities', s.act.id)).toBe(1);
  });

  it('a current editor with the right version deletes', async () => {
    const s = await setup(true);
    expect(
      await deleteActivity(testDb(), s.act.id, { expectedVersion: s.act.version, writer: { tripId: s.trip.id, userId: s.editor.id } }),
    ).toBe(true);
  });

  it('the collaborator roles the guard accepts are exactly the ones access.ts lets edit content', () => {
    const allowed = COLLABORATOR_ROLES.filter((r) => can(r, 'edit_content'));
    expect([...CONTENT_WRITER_COLLABORATOR_ROLES].sort()).toEqual([...allowed].sort());
  });
});

describe('move and reorder (SV-02, DB-03)', () => {
  const actPath = (s: Awaited<ReturnType<typeof setup>>) =>
    `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days/${s.day.id}/activities/${s.act.id}`;
  const dayOf = async (id: number) => Number((await testPool().query('SELECT day_id FROM activities WHERE id = $1', [id])).rows[0].day_id);

  it('a move with a stale If-Match gives 409 and the place stays on its day', async () => {
    const s = await setup(true);
    const day2 = await insertDay(s.dest.id, { date: '2026-03-02' });
    await testPool().query('UPDATE activities SET version = version + 1 WHERE id = $1', [s.act.id]);
    const res = await call('POST', `${actPath(s)}/move`, { sub: 'editor', body: { target_day_id: day2.id }, headers: { 'If-Match': '"1"' } });
    expect(res.status).toBe(409);
    expect(await dayOf(s.act.id)).toBe(s.day.id);
  });

  it('a move with the current If-Match goes through', async () => {
    const s = await setup(true);
    const day2 = await insertDay(s.dest.id, { date: '2026-03-02' });
    const res = await call('POST', `${actPath(s)}/move`, { sub: 'editor', body: { target_day_id: day2.id }, headers: { 'If-Match': `"${s.act.version}"` } });
    expect(res.status).toBe(200);
    expect(await dayOf(s.act.id)).toBe(day2.id);
  });

  it('a move by an editor who was just removed moves nothing', async () => {
    const s = await setup(true);
    const day2 = await insertDay(s.dest.id, { date: '2026-03-02' });
    await testPool().query('DELETE FROM trip_collaborators WHERE user_id = $1', [s.editor.id]);
    const moved = await moveActivityToDay(
      testDb(),
      { tripId: s.trip.id, actId: s.act.id, fromDayId: s.day.id, targetDayId: day2.id },
      { writer: { tripId: s.trip.id, userId: s.editor.id } },
    );
    expect(moved).toBeNull();
    expect(await dayOf(s.act.id)).toBe(s.day.id);
  });

  it('a reorder with a stale If-Match is 409 and reorders nothing (SV-04: the order has its own version)', async () => {
    const s = await setup(true);
    const second = await insertActivity(s.day.id, { order_index: 1 });
    const res = await call('POST', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days/${s.day.id}/activities/reorder`, {
      sub: 'editor',
      body: { ordered_ids: [second.id, s.act.id] },
      headers: { 'If-Match': '"9"' },
    });
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe('stale_trip');
    const { rows } = await testPool().query('SELECT id FROM activities WHERE day_id = $1 ORDER BY order_index, id', [s.day.id]);
    expect(rows.map((r) => r.id)).toEqual([s.act.id, second.id]);
  });

  it('a reorder by an editor who was just removed changes no order', async () => {
    const s = await setup(true);
    const second = await insertActivity(s.day.id, { order_index: 1 });
    await testPool().query('DELETE FROM trip_collaborators WHERE user_id = $1', [s.editor.id]);
    const out = await reorderActivities(testDb(), s.day.id, [second.id, s.act.id], { writer: { tripId: s.trip.id, userId: s.editor.id } });
    expect(out).toEqual([]);
    const { rows } = await testPool().query('SELECT id FROM activities WHERE day_id = $1 ORDER BY order_index, id', [s.day.id]);
    expect(rows.map((r) => r.id)).toEqual([s.act.id, second.id]);
  });
});

describe('content updates re-check the permission too (DB-03)', () => {
  it('a PATCH write by an editor who was just made a viewer changes nothing', async () => {
    const s = await setup(true);
    await testPool().query(`UPDATE trip_collaborators SET role = 'viewer' WHERE user_id = $1`, [s.editor.id]);
    const writer = { tripId: s.trip.id, userId: s.editor.id };
    expect(await updateActivity(testDb(), s.act.id, { name: 'late write' }, s.act.version, writer)).toBeUndefined();
    expect(await updateDay(testDb(), s.day.id, { label: 'late write' }, undefined, writer)).toBeUndefined();
    const { rows } = await testPool().query('SELECT name, version FROM activities WHERE id = $1', [s.act.id]);
    expect(rows[0]).toEqual({ name: s.act.name, version: s.act.version });
  });

  it('the owner still writes', async () => {
    const s = await setup(true);
    const updated = await updateActivity(testDb(), s.act.id, { name: 'owner write' }, s.act.version, { tripId: s.trip.id, userId: s.owner.id });
    expect(updated?.name).toBe('owner write');
  });
});
