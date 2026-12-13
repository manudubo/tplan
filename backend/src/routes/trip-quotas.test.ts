import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));
// No invitation e-mail leaves the test.
vi.mock('../auth/otp-email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/otp-email')>()),
  deliverEmail: async () => {},
}));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { closeTestPool, insertDay, insertDestination, insertTrip, insertUser, resetDb, testPool } from '../test-utils/db';
import { TRIP_QUOTAS } from '../db/queries/trip-quotas';
import { COLLABORATOR_LIMITS } from '../db/queries/collaborators';

// Audit 2026-12-12, SV-03: how many stops, days and places one trip may hold, and how many people it may have. The count
// and the insert run under the trip's write lock, so creates sent at once for the last free place give exactly one 201.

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
const q = async (sql: string, params: unknown[]) => (await testPool().query(sql, params)).rows;
const n = async (sql: string, params: unknown[]) => Number((await q(sql, params))[0].n);

async function setup() {
  const owner = await person('owner');
  const editor = await person('editor');
  const trip = await insertTrip(owner.id);
  await q(`INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by) VALUES ($1, $2, 'editor', 'accepted', $3)`, [trip.id, editor.id, owner.id]);
  const dest = await insertDestination(trip.id);
  const day = await insertDay(dest.id, { date: '2026-01-01' });
  return { owner, editor, trip, dest, day };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** Fill the trip with `left` free places of `resource` (rows written straight in the database). */
async function fillTo(s: Setup, resource: keyof typeof TRIP_QUOTAS, left: number) {
  const max = TRIP_QUOTAS[resource];
  if (resource === 'destinations') {
    await q(`INSERT INTO destinations (trip_id, city_name, country) SELECT $1, 'C' || g, 'Japan' FROM generate_series(1, $2::int) g`, [s.trip.id, max - left - 1]);
  } else if (resource === 'days') {
    await q(`INSERT INTO days (destination_id, date) SELECT $1, date '2026-01-02' + g FROM generate_series(1, $2::int) g`, [s.dest.id, max - left - 1]);
  } else {
    await q(`INSERT INTO activities (day_id, name) SELECT $1, 'A' || g FROM generate_series(1, $2::int) g`, [s.day.id, max - left]);
  }
}

const tripCount = {
  destinations: (s: Setup) => n(`SELECT count(*)::int AS n FROM destinations WHERE trip_id = $1`, [s.trip.id]),
  days: (s: Setup) => n(`SELECT count(*)::int AS n FROM days d JOIN destinations x ON x.id = d.destination_id WHERE x.trip_id = $1`, [s.trip.id]),
  activities: (s: Setup) =>
    n(`SELECT count(*)::int AS n FROM activities a JOIN days d ON d.id = a.day_id JOIN destinations x ON x.id = d.destination_id WHERE x.trip_id = $1`, [s.trip.id]),
};

let seq = 0;
const create = {
  destinations: (s: Setup, sub: string) => call('POST', `/api/trips/${s.trip.id}/destinations`, { sub, body: { city_name: `New ${++seq}`, country: 'Japan' } }),
  days: (s: Setup, sub: string) => call('POST', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days`, { sub, body: { date: `2028-01-${String((++seq % 28) + 1).padStart(2, '0')}` } }),
  activities: (s: Setup, sub: string) => call('POST', `/api/trips/${s.trip.id}/destinations/${s.dest.id}/days/${s.day.id}/activities`, { sub, body: { name: `New ${++seq}` } }),
};

describe.each(['destinations', 'days', 'activities'] as const)('per-trip quota: %s (SV-03)', (resource) => {
  it(`the last free place is taken, the next one is 422 trip_quota_exceeded (maximum ${TRIP_QUOTAS[resource]})`, async () => {
    const s = await setup();
    await fillTo(s, resource, 1);
    expect((await create[resource](s, 'editor')).status).toBe(201);
    const refused = await create[resource](s, 'owner');
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.headers.get('content-type')).toContain('application/problem+json');
    expect(refused.body).toMatchObject({ code: 'trip_quota_exceeded', resource, maximum: TRIP_QUOTAS[resource], issues: [] });
    expect(await tripCount[resource](s)).toBe(TRIP_QUOTAS[resource]);
  });

  it('five creates sent at once for the last free place: one is written, four are refused', async () => {
    const s = await setup();
    await fillTo(s, resource, 1);
    const answers = await Promise.all([0, 1, 2, 3, 4].map((i) => create[resource](s, i % 2 ? 'owner' : 'editor')));
    expect(answers.map((a) => a.status).sort()).toEqual([201, 422, 422, 422, 422]);
    expect(await tripCount[resource](s)).toBe(TRIP_QUOTAS[resource]);
  });
});

describe('collaborators per trip (SV-03)', () => {
  it(`invitations sent at once for the last free place of the trip (${COLLABORATOR_LIMITS.perTrip}): one row, the rest 409 collaborator_limit`, async () => {
    const s = await setup();
    // The editor is one member; fill all but one place with pending invitations of other accounts.
    for (let i = 0; i < COLLABORATOR_LIMITS.perTrip - 2; i++) {
      const u = await person(`member${i}`);
      await q(`INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, expires_at) VALUES ($1, $2, 'viewer', $3, now() + interval '1 day')`, [s.trip.id, u.id, s.owner.id]);
    }
    for (let i = 0; i < 4; i++) await person(`late${i}`);
    const answers = await Promise.all([0, 1, 2, 3].map((i) =>
      call('POST', `/api/trips/${s.trip.id}/collaborators`, { sub: 'owner', body: { email: `late${i}@example.com`, role: 'viewer' } })));
    expect(answers.map((a) => a.status).sort()).toEqual([202, 409, 409, 409]);
    expect(answers.filter((a) => a.status === 409).every((a) => (a.body as { code?: string }).code === 'collaborator_limit')).toBe(true);
    expect(await n(`SELECT count(*)::int AS n FROM trip_collaborators WHERE trip_id = $1`, [s.trip.id])).toBe(COLLABORATOR_LIMITS.perTrip);
  });
});

describe('pending invitations per owner across all trips', () => {
  it(`invitations sent at once from different trips for the owner's last free place (${COLLABORATOR_LIMITS.pendingPerOwner}): one row, the rest 409 pending_invitations`, async () => {
    const s = await setup();
    // All but one of the owner's places are taken by live pending invitations spread over other trips.
    for (let i = 0; i < COLLABORATOR_LIMITS.pendingPerOwner - 1; i++) {
      const other = await insertTrip(s.owner.id);
      const u = await person(`pend${i}`);
      await q(`INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, expires_at) VALUES ($1, $2, 'viewer', $3, now() + interval '1 day')`, [other.id, u.id, s.owner.id]);
    }
    // Five fresh trips, one invitation each, all sent at once: each takes its own trip's lock, so only the owner-wide
    // lock keeps them from all counting the same last place.
    const fresh = await Promise.all([0, 1, 2, 3, 4].map(() => insertTrip(s.owner.id)));
    for (let i = 0; i < 5; i++) await person(`race${i}`);
    const answers = await Promise.all(fresh.map((t, i) =>
      call('POST', `/api/trips/${t.id}/collaborators`, { sub: 'owner', body: { email: `race${i}@example.com`, role: 'viewer' } })));
    expect(answers.map((a) => a.status).sort()).toEqual([202, 409, 409, 409, 409]);
    for (const a of answers.filter((x) => x.status === 409)) {
      expect(a.body).toMatchObject({ code: 'collaborator_limit', limit: 'pending_invitations', maximum: COLLABORATOR_LIMITS.pendingPerOwner });
    }
    expect(await n(`SELECT count(*)::int AS n FROM trip_collaborators WHERE invited_by = $1 AND status = 'pending'`, [s.owner.id]))
      .toBe(COLLABORATOR_LIMITS.pendingPerOwner);
  });

  it('a Resend of an expired invitation on another trip cannot pass the owner ceiling either', async () => {
    const s = await setup();
    for (let i = 0; i < COLLABORATOR_LIMITS.pendingPerOwner - 1; i++) {
      const other = await insertTrip(s.owner.id);
      const u = await person(`pend${i}`);
      await q(`INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, expires_at) VALUES ($1, $2, 'viewer', $3, now() + interval '1 day')`, [other.id, u.id, s.owner.id]);
    }
    const expired: { trip: number; row: number }[] = [];
    for (let i = 0; i < 4; i++) {
      const t = await insertTrip(s.owner.id);
      const u = await person(`old${i}`);
      const [row] = await q(`INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, expires_at) VALUES ($1, $2, 'viewer', $3, now() - interval '1 day') RETURNING id`, [t.id, u.id, s.owner.id]);
      expired.push({ trip: t.id, row: Number(row.id) });
    }
    const answers = await Promise.all(expired.map((e) => call('POST', `/api/trips/${e.trip}/collaborators/${e.row}/resend`, { sub: 'owner' })));
    expect(answers.map((a) => a.status).sort()).toEqual([200, 409, 409, 409]);
    expect(await n(`SELECT count(*)::int AS n FROM trip_collaborators WHERE invited_by = $1 AND status = 'pending' AND expires_at > now()`, [s.owner.id]))
      .toBe(COLLABORATOR_LIMITS.pendingPerOwner);
  });
});
