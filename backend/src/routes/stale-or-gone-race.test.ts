import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

// Code review of round 3, item 2, for the routes that read the row before writing it (trip, destination, day, place,
// leg, move, reorder): a row that is already gone is their normal 404 at the read. What this file pins is the window
// between that read and the conditional write: `race.before` runs once, right before the write statement, and deletes
// the row on another connection, as a concurrent request would.
const { race, once } = vi.hoisted(() => {
  const race = { before: null as null | (() => Promise<void>) };
  const once =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const hook = race.before;
      race.before = null;
      if (hook) await hook();
      return fn(...args);
    };
  return { race, once };
});
vi.mock('../db', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db')>();
  return {
    ...real,
    updateTrip: once(real.updateTrip),
    deleteTrip: once(real.deleteTrip),
    updateDestination: once(real.updateDestination),
    deleteDestination: once(real.deleteDestination),
    updateDay: once(real.updateDay),
    deleteDay: once(real.deleteDay),
    updateActivity: once(real.updateActivity),
    deleteActivity: once(real.deleteActivity),
    moveActivityToDay: once(real.moveActivityToDay),
    updateTransit: once(real.updateTransit),
    deleteTransit: once(real.deleteTransit),
  };
});
vi.mock('../db/queries/activities', async (importOriginal) => {
  const real = await importOriginal<typeof import('../db/queries/activities')>();
  return { ...real, claimDayOrder: once(real.claimDayOrder) };
});

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertActivity, insertDay, insertDestination, insertTrip, insertUser, resetDb, testEnv, testPool } from '../test-utils/db';

beforeEach(async () => {
  race.before = null;
  await resetDb();
});
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const v = (n: number) => ({ 'If-Match': `"${n}"` });
const sql = (text: string, params: unknown[]) => testPool().query(text, params);

async function world() {
  const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner' });
  const editor = await insertUser({ keycloak_id: 'editor', email: 'editor@example.com', name: 'editor' });
  const trip = await insertTrip(owner.id, { name: 'Trip' });
  await sql(`INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by) VALUES ($1, $2, 'editor', 'accepted', $3)`, [
    trip.id,
    editor.id,
    owner.id,
  ]);
  const dest = await insertDestination(trip.id);
  const dest2 = await insertDestination(trip.id, { order_index: 1 });
  const day = await insertDay(dest.id);
  const day2 = await insertDay(dest.id, { date: '2026-03-02' });
  const act = await insertActivity(day.id, { order_index: 0 });
  const leg = await call('POST', `/api/trips/${trip.id}/transits`, {
    sub: 'owner',
    body: { from_destination_id: dest.id, to_destination_id: dest2.id, mode: 'train' },
  });
  expect(leg.status).toBe(201);
  const T = `/api/trips/${trip.id}`;
  const D = `${T}/destinations/${dest.id}`;
  const Y = `${D}/days/${day.id}`;
  return { trip, dest, day, day2, act, legId: (leg.body['data'] as { id: number }).id, T, D, Y };
}
type World = Awaited<ReturnType<typeof world>>;

interface Case {
  name: string;
  sub: 'owner' | 'editor';
  method: string;
  path: (w: World) => string;
  body?: (w: World) => unknown;
  /** Deletes the row the request names, from another connection. */
  remove: (w: World) => Promise<unknown>;
}

const CASES: Case[] = [
  { name: 'trip PATCH', sub: 'owner', method: 'PATCH', path: (w) => w.T, body: () => ({ name: 'x' }), remove: (w) => sql('DELETE FROM trips WHERE id = $1', [w.trip.id]) },
  { name: 'trip DELETE', sub: 'owner', method: 'DELETE', path: (w) => w.T, remove: (w) => sql('DELETE FROM trips WHERE id = $1', [w.trip.id]) },
  { name: 'destination PATCH', sub: 'editor', method: 'PATCH', path: (w) => w.D, body: () => ({ city_name: 'x' }), remove: (w) => sql('DELETE FROM destinations WHERE id = $1', [w.dest.id]) },
  { name: 'destination DELETE', sub: 'editor', method: 'DELETE', path: (w) => w.D, remove: (w) => sql('DELETE FROM destinations WHERE id = $1', [w.dest.id]) },
  { name: 'day PATCH', sub: 'editor', method: 'PATCH', path: (w) => w.Y, body: () => ({ label: 'x' }), remove: (w) => sql('DELETE FROM days WHERE id = $1', [w.day.id]) },
  { name: 'day DELETE', sub: 'editor', method: 'DELETE', path: (w) => w.Y, remove: (w) => sql('DELETE FROM days WHERE id = $1', [w.day.id]) },
  { name: 'place PATCH', sub: 'editor', method: 'PATCH', path: (w) => `${w.Y}/activities/${w.act.id}`, body: () => ({ name: 'x' }), remove: (w) => sql('DELETE FROM activities WHERE id = $1', [w.act.id]) },
  { name: 'place DELETE', sub: 'editor', method: 'DELETE', path: (w) => `${w.Y}/activities/${w.act.id}`, remove: (w) => sql('DELETE FROM activities WHERE id = $1', [w.act.id]) },
  { name: 'place move', sub: 'editor', method: 'POST', path: (w) => `${w.Y}/activities/${w.act.id}/move`, body: (w) => ({ target_day_id: w.day2.id }), remove: (w) => sql('DELETE FROM activities WHERE id = $1', [w.act.id]) },
  { name: 'reorder', sub: 'editor', method: 'POST', path: (w) => `${w.Y}/activities/reorder`, body: (w) => ({ ordered_ids: [w.act.id] }), remove: (w) => sql('DELETE FROM days WHERE id = $1', [w.day.id]) },
  { name: 'leg PATCH', sub: 'editor', method: 'PATCH', path: (w) => `${w.T}/transits/${w.legId}`, body: () => ({ notes: 'x' }), remove: (w) => sql('DELETE FROM transits WHERE id = $1', [w.legId]) },
  { name: 'leg DELETE', sub: 'editor', method: 'DELETE', path: (w) => `${w.T}/transits/${w.legId}`, remove: (w) => sql('DELETE FROM transits WHERE id = $1', [w.legId]) },
];

describe.each([
  ['API_STATUS_V2 off', false],
  ['API_STATUS_V2 on', true],
])('a row deleted between the read and the versioned write is 404 (%s)', (_mode, v2) => {
  const env = testEnv(v2 ? { API_STATUS_V2: 'true' } : {});
  it.each(CASES.map((k) => [k.name, k] as const))('%s', async (_name, k) => {
    const w = await world();
    race.before = async () => {
      await k.remove(w);
    };
    const res = await call(k.method, k.path(w), { sub: k.sub, env, headers: v(1), ...(k.body ? { body: k.body(w) } : {}) });
    expect(race.before).toBeNull(); // the window was hit
    expect(res.status).toBe(404);
    expect(res.body['code']).toBe('not_found');
  });
});

describe.each([
  ['API_STATUS_V2 off', false, 409],
  ['API_STATUS_V2 on', true, 412],
])('a row changed (not deleted) in the same window stays stale (%s)', (_mode, v2, staleStatus) => {
  const env = testEnv(v2 ? { API_STATUS_V2: 'true' } : {});
  it.each([
    ['place DELETE', `UPDATE activities SET version = version + 1`],
    ['trip PATCH', `UPDATE trips SET version = version + 1`],
  ] as const)('%s', async (name, bump) => {
    const w = await world();
    const k = CASES.find((c) => c.name === name)!;
    race.before = async () => {
      await sql(bump, []);
    };
    const res = await call(k.method, k.path(w), { sub: k.sub, env, headers: v(1), ...(k.body ? { body: k.body(w) } : {}) });
    expect(res.status).toBe(staleStatus);
    expect(res.body['code']).toBe('stale_trip');
  });
});
