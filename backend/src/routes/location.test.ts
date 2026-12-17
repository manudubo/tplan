import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

// Real routes + real Postgres; only JWT verification is faked (ARCH-03).
vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { LOCATION_MEMBER } from '../db/queries/idempotency';
import { ROUTES } from '../openapi/registry';
import { call, type CallResult } from '../test-utils/app';
import { closeTestPool, insertDay, insertDestination, insertTrip, insertUser, resetDb, testEnv, testPool } from '../test-utils/db';

// BE-08 point 5 (docs/api/status-codes-transition.md): every 201 names the row it created in `Location`, and a create
// repeated with the same Idempotency-Key answers the same Location again. Additive, so it is on without API_STATUS_V2.

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const KEY = '7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

async function world() {
  const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner', email_verified_at: new Date() });
  const guest = await insertUser({ keycloak_id: 'guest', email: 'guest@example.com', name: 'guest', email_verified_at: new Date() });
  const trip = await insertTrip(owner.id);
  const dest = await insertDestination(trip.id);
  const dest2 = await insertDestination(trip.id);
  const day = await insertDay(dest.id);
  const member = (
    await testPool().query(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by, accepted_at) VALUES ($1, $2, 'editor', 'accepted', $3, now()) RETURNING id`,
      [trip.id, guest.id, owner.id],
    )
  ).rows[0].id as number;
  return { trip: trip.id, dest: dest.id, dest2: dest2.id, day: day.id, member };
}
type W = Awaited<ReturnType<typeof world>>;

const idOf = (res: CallResult) => (res.body['data'] as { id: number }).id;

/** Each 201 of the API: the request, and the Location it must answer (from the created row). */
const CREATES: Array<{ route: string; send: (w: W) => Promise<CallResult>; location: (w: W, res: CallResult) => string }> = [
  {
    route: 'post /api/trips',
    send: () => call('POST', '/api/trips', { sub: 'owner', body: { name: 'Kansai' } }),
    location: (_w, res) => `/api/trips/${idOf(res)}`,
  },
  {
    route: 'post /api/trips/import',
    send: () => call('POST', '/api/trips/import', { sub: 'owner', body: { name: 'Imported', destinations: [{ city_name: 'Kyoto', country: 'Japan', days: [] }] } }),
    location: (_w, res) => `/api/trips/${idOf(res)}`,
  },
  {
    route: 'post /api/trips/{tripId}/destinations',
    send: (w) => call('POST', `/api/trips/${w.trip}/destinations`, { sub: 'owner', body: { city_name: 'Nara', country: 'Japan' } }),
    location: (w, res) => `/api/trips/${w.trip}/destinations/${idOf(res)}`,
  },
  {
    route: 'post /api/trips/{tripId}/destinations/{destId}/days',
    send: (w) => call('POST', `/api/trips/${w.trip}/destinations/${w.dest}/days`, { sub: 'owner', body: { date: '2026-03-05' } }),
    location: (w, res) => `/api/trips/${w.trip}/destinations/${w.dest}/days/${idOf(res)}`,
  },
  {
    route: 'post /api/trips/{tripId}/destinations/{destId}/days/{dayId}/activities',
    send: (w) => call('POST', `/api/trips/${w.trip}/destinations/${w.dest}/days/${w.day}/activities`, { sub: 'owner', body: { name: 'Todai-ji' } }),
    location: (w, res) => `/api/trips/${w.trip}/destinations/${w.dest}/days/${w.day}/activities/${idOf(res)}`,
  },
  {
    route: 'post /api/trips/{tripId}/transits',
    send: (w) => call('POST', `/api/trips/${w.trip}/transits`, { sub: 'owner', body: { from_destination_id: w.dest, to_destination_id: w.dest2, mode: 'train' } }),
    location: (w, res) => `/api/trips/${w.trip}/transits/${idOf(res)}`,
  },
  {
    route: 'post /api/trips/{tripId}/bank',
    send: (w) => call('POST', `/api/trips/${w.trip}/bank`, { sub: 'owner', body: { name: 'Nanzen-ji' } }),
    location: (w, res) => `/api/trips/${w.trip}/bank/${idOf(res)}`,
  },
  {
    route: 'post /api/trips/{tripId}/expenses',
    send: (w) =>
      call('POST', `/api/trips/${w.trip}/expenses`, {
        sub: 'owner',
        body: { kind: 'actual', category: 'food', description: 'Ramen', amount_minor: 1500, currency: 'JPY', paid_on: '2026-03-02' },
      }),
    location: (w, res) => `/api/trips/${w.trip}/expenses/${idOf(res)}`,
  },
  {
    route: 'post /api/trips/{tripId}/calendar',
    send: (w) => call('POST', `/api/trips/${w.trip}/calendar`, { sub: 'owner' }),
    location: (w) => `/api/trips/${w.trip}/calendar`,
  },
  {
    route: 'post /api/trips/{tripId}/transfer',
    send: (w) => call('POST', `/api/trips/${w.trip}/transfer`, { sub: 'owner', body: { collaborator_id: w.member } }),
    location: (w) => `/api/trips/${w.trip}/transfer`,
  },
  {
    // Invite links (0040): the link row, never the token.
    route: 'post /api/trips/{tripId}/invite-links',
    send: (w) => call('POST', `/api/trips/${w.trip}/invite-links`, { sub: 'owner', body: { role: 'viewer' } }),
    location: (w, res) => `/api/trips/${w.trip}/invite-links/${idOf(res)}`,
  },
  {
    // Item 15: the planner agent's run (flag on only here; the model answers through a stubbed fetch, no network).
    route: 'post /api/agent/trips/{tripId}/runs',
    send: async (w) => {
      const answer = { candidates: [{ content: { role: 'model', parts: [{ text: 'Nada que cambiar.' }] }, finishReason: 'STOP' }] };
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(answer), { status: 200 })));
      try {
        return await call('POST', `/api/agent/trips/${w.trip}/runs`, {
          sub: 'owner',
          env: testEnv({ AI_AGENT_ENABLED: 'true' }),
          headers: { 'X-AI-Key': 'FAKE-location-test-key' },
          body: { provider: 'gemini', request: 'Revisá el viaje' },
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
    location: (_w, res) => `/api/agent/runs/${((res.body['data'] as { run: { id: number } }).run).id}`,
  },
  {
    route: 'get /api/users/me',
    send: () => call('GET', '/api/users/me', { sub: 'newcomer' }),
    location: () => '/api/users/me',
  },
];

describe('Location on every 201 (BE-08 point 5)', () => {
  it.each(CREATES.map((c) => [c.route, c] as const))('%s', async (_route, c) => {
    const w = await world();
    const res = await c.send(w);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.headers.get('location')).toBe(c.location(w, res));
  });

  it('a 200 that created nothing has no Location (a second calendar link, a second /users/me)', async () => {
    const w = await world();
    await call('POST', `/api/trips/${w.trip}/calendar`, { sub: 'owner' });
    const again = await call('POST', `/api/trips/${w.trip}/calendar`, { sub: 'owner' });
    expect(again.status).toBe(200);
    expect(again.headers.get('location')).toBeNull();
    await call('GET', '/api/users/me', { sub: 'newcomer' });
    expect((await call('GET', '/api/users/me', { sub: 'newcomer' })).headers.get('location')).toBeNull();
  });

  it('with API_STATUS_V2, /users/me is a 200 and so names nothing (point 4)', async () => {
    const res = await call('GET', '/api/users/me', { sub: 'newcomer', env: testEnv({ API_STATUS_V2: 'true' }) });
    expect(res.status).toBe(200);
    expect(res.headers.get('location')).toBeNull();
  });

  it('every 201 of the OpenAPI registry is covered here or says why it has no Location', () => {
    const created = ROUTES.filter((r) => (r.ok ?? []).some((ok) => ok.status === 201));
    const covered = new Set(CREATES.map((c) => c.route));
    const uncovered = created.filter((r) => r.noLocation === undefined && !covered.has(`${r.method} ${r.path}`));
    expect(uncovered.map((r) => `${r.method} ${r.path}`)).toEqual([]);
    for (const r of created.filter((r) => r.noLocation !== undefined)) expect(covered.has(`${r.method} ${r.path}`)).toBe(false);
  });
});

describe('Idempotency-Key replays keep the Location (BE-08 point 5)', () => {
  const idem = { 'Idempotency-Key': KEY };
  const replays: Array<[string, (w: W) => string, Record<string, unknown>]> = [
    ['destination', (w) => `/api/trips/${w.trip}/destinations`, { city_name: 'Nara', country: 'Japan' }],
    ['day', (w) => `/api/trips/${w.trip}/destinations/${w.dest}/days`, { date: '2026-03-06' }],
    ['activity', (w) => `/api/trips/${w.trip}/destinations/${w.dest}/days/${w.day}/activities`, { name: 'Kasuga' }],
    ['idea of the place bank', (w) => `/api/trips/${w.trip}/bank`, { name: 'Gion' }],
    ['expense', (w) => `/api/trips/${w.trip}/expenses`, { kind: 'actual', category: 'food', description: 'Tea', amount_minor: 500, currency: 'JPY', paid_on: '2026-03-02' }],
  ];

  it.each(replays)('%s: the replay answers the first Location and body, without the stored marker', async (_name, url, body) => {
    const w = await world();
    const first = await call('POST', url(w), { sub: 'owner', body, headers: idem });
    const again = await call('POST', url(w), { sub: 'owner', body, headers: idem });
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers.get('idempotent-replayed')).toBe('true');
    expect(first.headers.get('location')).toBe(`${url(w)}/${idOf(first)}`);
    expect(again.headers.get('location')).toBe(first.headers.get('location'));
    expect(again.body).toEqual(first.body);
    expect(Object.keys(again.body)).not.toContain(LOCATION_MEMBER);
  });

  it('a key stored before point 5 (no Location kept) replays its body as before, without a Location', async () => {
    const w = await world();
    const body = { name: 'Kasuga' };
    const url = `/api/trips/${w.trip}/destinations/${w.dest}/days/${w.day}/activities`;
    const first = await call('POST', url, { sub: 'owner', body, headers: idem });
    // What store() wrote before this change: the body alone.
    await testPool().query(`UPDATE idempotency_keys SET response = response - $1`, [LOCATION_MEMBER]);
    const again = await call('POST', url, { sub: 'owner', body, headers: idem });
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(again.headers.get('location')).toBeNull();
  });
});
