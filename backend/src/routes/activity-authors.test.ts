import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));
vi.mock('../auth/otp-email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/otp-email')>()),
  deliverEmail: async () => {},
}));

import app from '../index';
import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { closeTestPool, insertActivity, insertDay, insertDestination, insertTrip, insertUser, resetDb, testEnv, testPool } from '../test-utils/db';

// WP-16: "Added by X". The author of a place is recorded when it is created and joined only by GET /trips/:id, only for
// the owner and the accepted collaborators of that trip, only when somebody else works on the trip, display name only.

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

// The fake auth sets the token's name claim to the subject and the app refreshes the stored name from it on every call, so a
// person's display name in these tests is their subject.
const person = (sub: string, name: string) =>
  insertUser({ keycloak_id: sub, email: `${sub}@example.com`, name, email_verified_at: new Date() });

async function accept(tripId: number, ownerId: number, sub: string, role: 'viewer' | 'editor') {
  await testPool().query(
    `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by)
     SELECT $1, id, $3, 'accepted', $2 FROM users WHERE keycloak_id = $4`,
    [tripId, ownerId, role, sub],
  );
}

async function setup() {
  const owner = await person('owner', 'owner');
  const editor = await person('editor', 'editor');
  const viewer = await person('viewer', 'viewer');
  await person('stranger', 'stranger');
  const trip = await insertTrip(owner.id);
  const dest = await insertDestination(trip.id);
  const day = await insertDay(dest.id);
  return { owner, editor, viewer, trip, dest, day };
}

const addPlace = (s: { trip: { id: number }; dest: { id: number }; day: { id: number } }, sub: string, name: string, headers: Record<string, string> = {}) =>
  call('POST', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days/${s.day.id}/activities`, { sub, body: { name }, headers });

interface PlaceJson { name: string; added_by_name?: string; added_by_you?: boolean; created_by?: unknown; user_id?: unknown }
async function placesOf(tripId: number, sub: string): Promise<PlaceJson[]> {
  const res = await call('GET', `/api/trips/${tripId}`, { sub });
  expect(res.status).toBe(200);
  const trip = res.body['data'] as { destinations: { days: { activities: PlaceJson[] }[] }[] };
  return trip.destinations.flatMap((d) => d.days.flatMap((day) => day.activities));
}

describe('who created a place is recorded by every create path', () => {
  it('POST of a place, with and without an Idempotency-Key, writes one author row for the caller', async () => {
    const s = await setup();
    await accept(s.trip.id, s.owner.id, 'editor', 'editor');
    expect((await addPlace(s, 'owner', 'By owner')).status).toBe(201);
    expect((await addPlace(s, 'editor', 'By editor with key', { 'Idempotency-Key': 'wp16-key-0001' })).status).toBe(201);
    // The same key again replays and creates nothing, so there is still exactly one row per place.
    expect((await addPlace(s, 'editor', 'By editor with key', { 'Idempotency-Key': 'wp16-key-0001' })).status).toBe(201);
    const { rows } = await testPool().query(
      `SELECT a.name, u.keycloak_id AS sub FROM activity_authors aa
         JOIN activities a ON a.id = aa.activity_id JOIN users u ON u.id = aa.user_id ORDER BY a.id`,
    );
    expect(rows).toEqual([
      { name: 'By owner', sub: 'owner' },
      { name: 'By editor with key', sub: 'editor' },
    ]);
  });

  it('a place that has no author row (created before 0032) simply has no name', async () => {
    const s = await setup();
    await accept(s.trip.id, s.owner.id, 'editor', 'editor');
    await insertActivity(s.day.id, { name: 'Old place' });
    const [old] = await placesOf(s.trip.id, 'owner');
    expect(old!.name).toBe('Old place');
    expect(old).not.toHaveProperty('added_by_name');
  });
});

describe('GET /trips/:id carries the author name for the people on the trip', () => {
  it('a shared trip: the owner sees "you" on their places and the editor on theirs, and the other way round', async () => {
    const s = await setup();
    await accept(s.trip.id, s.owner.id, 'editor', 'editor');
    await accept(s.trip.id, s.owner.id, 'viewer', 'viewer');
    await addPlace(s, 'owner', 'Owner place');
    await addPlace(s, 'editor', 'Editor place');

    const asOwner = await placesOf(s.trip.id, 'owner');
    expect(asOwner.map((p) => [p.name, p.added_by_name, p.added_by_you])).toEqual([
      ['Owner place', 'owner', true],
      ['Editor place', 'editor', false],
    ]);
    const asEditor = await placesOf(s.trip.id, 'editor');
    expect(asEditor.map((p) => [p.name, p.added_by_name, p.added_by_you])).toEqual([
      ['Owner place', 'owner', false],
      ['Editor place', 'editor', true],
    ]);
    const asViewer = await placesOf(s.trip.id, 'viewer');
    expect(asViewer.map((p) => [p.added_by_name, p.added_by_you])).toEqual([['owner', false], ['editor', false]]);
  });

  it('shared_with_others is true on a trip with an accepted collaborator and absent on a single-person trip', async () => {
    const s = await setup();
    const alone = await call('GET', `/api/trips/${s.trip.id}`, { sub: 'owner' });
    expect(alone.body['data']).not.toHaveProperty('shared_with_others');
    await accept(s.trip.id, s.owner.id, 'viewer', 'viewer');
    for (const sub of ['owner', 'viewer']) {
      const shared = await call('GET', `/api/trips/${s.trip.id}`, { sub });
      expect((shared.body['data'] as { shared_with_others?: boolean }).shared_with_others).toBe(true);
    }
  });

  it('a single-person trip carries no names at all, and never the internal ids', async () => {
    const s = await setup();
    await addPlace(s, 'owner', 'Mine');
    const [mine] = await placesOf(s.trip.id, 'owner');
    expect(mine).not.toHaveProperty('added_by_name');
    expect(mine).not.toHaveProperty('added_by_you');
    expect(mine).not.toHaveProperty('created_by');
    expect(mine).not.toHaveProperty('user_id');
  });

  it('a pending invitation is not "somebody else on the trip" yet', async () => {
    const s = await setup();
    await testPool().query(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by) VALUES ($1, $2, 'editor', 'pending', $3)`,
      [s.trip.id, s.editor.id, s.owner.id],
    );
    await addPlace(s, 'owner', 'Mine');
    expect(await placesOf(s.trip.id, 'owner')).toEqual([expect.not.objectContaining({ added_by_name: expect.anything() })]);
  });

  it('a person who left or was removed shows no name; the places stay', async () => {
    const s = await setup();
    await accept(s.trip.id, s.owner.id, 'editor', 'editor');
    await accept(s.trip.id, s.owner.id, 'viewer', 'viewer');
    await addPlace(s, 'editor', 'Editor place');
    await addPlace(s, 'owner', 'Owner place');
    await testPool().query(`DELETE FROM trip_collaborators WHERE user_id = $1`, [s.editor.id]);
    const places = await placesOf(s.trip.id, 'owner');
    expect(places.map((p) => [p.name, p.added_by_name])).toEqual([['Editor place', undefined], ['Owner place', 'owner']]);
  });

  it('an erased account (name emptied) shows no name', async () => {
    const s = await setup();
    await accept(s.trip.id, s.owner.id, 'editor', 'editor');
    await addPlace(s, 'editor', 'Editor place');
    await testPool().query(`UPDATE users SET name = '' WHERE id = $1`, [s.editor.id]);
    const [p] = await placesOf(s.trip.id, 'owner');
    expect(p).not.toHaveProperty('added_by_name');
  });

  it('never exposes an e-mail: the payload of a shared trip holds no collaborator address', async () => {
    const s = await setup();
    await accept(s.trip.id, s.owner.id, 'editor', 'editor');
    await addPlace(s, 'editor', 'Editor place');
    for (const sub of ['owner', 'editor']) {
      const res = await call('GET', `/api/trips/${s.trip.id}`, { sub });
      expect(JSON.stringify(res.body)).not.toContain('@example.com');
    }
  });

  it('a stranger still gets 404 and learns nothing', async () => {
    const s = await setup();
    await accept(s.trip.id, s.owner.id, 'editor', 'editor');
    await addPlace(s, 'editor', 'Editor place');
    const res = await call('GET', `/api/trips/${s.trip.id}`, { sub: 'stranger' });
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain('editor');
  });
});

describe('the other ways a place is read never carry the author', () => {
  it('the public page of a shared, public trip shows no name and no id', async () => {
    const s = await setup();
    await accept(s.trip.id, s.owner.id, 'editor', 'editor');
    await addPlace(s, 'editor', 'Editor place');
    await testPool().query('UPDATE trips SET is_public = true WHERE id = $1', [s.trip.id]);
    const slug = (await testPool().query('SELECT public_slug FROM trips WHERE id = $1', [s.trip.id])).rows[0].public_slug as string;
    const res = await app.request(`/api/public/trips/${slug}`, {}, testEnv());
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('Editor place');
    expect(text).not.toContain('"editor"');
    expect(text).not.toContain('added_by');
    expect(text).not.toContain('created_by');
  });

  it('the create, list and update answers of a place are what they were (no author field)', async () => {
    const s = await setup();
    const created = await addPlace(s, 'owner', 'Mine');
    const data = created.body['data'] as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual(
      ['address', 'day_id', 'id', 'is_generic', 'is_optional', 'lat', 'lng', 'maps_url', 'name', 'notes', 'order_index', 'time', 'version'],
    );
    const list = await call('GET', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days/${s.day.id}/activities`, { sub: 'owner' });
    expect(Object.keys((list.body['data'] as Record<string, unknown>[])[0]!).sort()).toEqual(Object.keys(data).sort());
  });
});

describe('the author row follows the place and the person', () => {
  it('deleting the place, or the account data, removes the row', async () => {
    const s = await setup();
    await accept(s.trip.id, s.owner.id, 'editor', 'editor');
    const a = await addPlace(s, 'editor', 'Editor place');
    const b = await addPlace(s, 'owner', 'Owner place');
    const count = async () => (await testPool().query('SELECT count(*)::int AS n FROM activity_authors')).rows[0].n as number;
    expect(await count()).toBe(2);
    const id = (a.body['data'] as { id: number }).id;
    expect((await call('DELETE', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days/${s.day.id}/activities/${id}`, { sub: 'owner', headers: { 'If-Match': '"1"' } })).status).toBe(200);
    expect(await count()).toBe(1);
    await testPool().query('DELETE FROM trips WHERE id = $1', [s.trip.id]);
    expect(await count()).toBe(0);
    expect(b.status).toBe(201);
  });

  it('importing a trip (the AI planner) records the importer as the author of every place', async () => {
    await person('owner', 'owner');
    const res = await call('POST', '/api/trips/import', {
      sub: 'owner',
      body: {
        name: 'Imported',
        destinations: [{ city_name: 'Kyoto', country: 'JP', days: [{ date: '2026-03-01', activities: [{ name: 'Temple' }, { name: 'Market' }] }] }],
      },
    });
    expect(res.status).toBe(201);
    const { rows } = await testPool().query(`SELECT count(*)::int AS n FROM activity_authors aa JOIN users u ON u.id = aa.user_id WHERE u.keycloak_id = 'owner'`);
    expect(rows[0].n).toBe(2);
  });
});
