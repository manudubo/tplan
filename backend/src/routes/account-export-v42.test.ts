import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertDestination, insertTrip, resetDb, testPool } from '../test-utils/db';
import { installFakeKeycloak, kcId, type FakeKeycloak } from '../test-utils/fake-keycloak';
import { setDeletionLedger } from '../account/deletion';
import { EXPORT_VERSION } from '../account/export';

// ACC-01-EXPORT-V42: the export carries the legs between stops, the owner's budget, the collaborators as role
// and dates only, and the state (never the token) of the calendar link. Real Postgres, fake Keycloak.

let kc: FakeKeycloak;

beforeEach(async () => {
  await resetDb();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  kc = installFakeKeycloak();
  setDeletionLedger({ async record() {} });
});
afterEach(() => {
  setDeletionLedger(null);
  kc.uninstall();
  vi.restoreAllMocks();
});
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

async function signUp(email: string, name: string) {
  const sub = kcId();
  kc.add(sub);
  const headers = { 'x-test-email': email, 'x-test-name': name };
  const res = await call('GET', '/api/users/me', { sub, env: kc.env, headers });
  expect(res.status).toBe(201);
  return { sub, id: (res.body['data'] as { id: number }).id, headers };
}

const TOKEN = 'A'.repeat(43);

const q = (text: string, params: unknown[]) => testPool().query(text, params);

async function richTrip(ownerId: number, collaboratorId: number) {
  const trip = await insertTrip(ownerId, { name: 'Rich' });
  const a = await insertDestination(trip.id, { city_name: 'Tokyo' });
  const b = await insertDestination(trip.id, { city_name: 'Kyoto' });
  const { rows: legs } = await q(
    `INSERT INTO transits (trip_id, from_destination_id, to_destination_id, mode, carrier, number, reference_code, depart_at, arrive_at, notes, price_minor, price_currency, order_index)
     VALUES ($1, $2, $3, 'train', 'JR', 'N700', 'ABC123', '2026-03-02 09:00:00', '2026-03-02 11:15:00', 'window seat', 1450000, 'JPY', 0) RETURNING id`,
    [trip.id, a.id, b.id],
  );
  await q(`INSERT INTO trip_budgets (trip_id, base_currency) VALUES ($1, 'EUR')`, [trip.id]);
  await q(
    `INSERT INTO trip_expenses (trip_id, kind, category, description, amount_minor, currency, paid_on, transit_id)
     VALUES ($1, 'actual', 'transport', 'Shinkansen', 1450000, 'JPY', '2026-03-02', $2)`,
    [trip.id, legs[0].id],
  );
  await q(`INSERT INTO trip_fx_rates (trip_id, currency, rate_e8, as_of) VALUES ($1, 'JPY', 620000, '2026-03-01')`, [trip.id]);
  await q(
    `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status, accepted_at) VALUES ($1, $2, 'editor', $3, 'accepted', now())`,
    [trip.id, collaboratorId, ownerId],
  );
  await q(`INSERT INTO trip_calendar_feeds (trip_id, token) VALUES ($1, $2)`, [trip.id, TOKEN]);
  return trip;
}

describe('GET /api/users/me/export, versions 2 and 3', () => {
  it('has the legs, the budget, the collaborators and the calendar state of the owner\'s trip', async () => {
    const owner = await signUp('ana@example.com', 'Ana Owner');
    const guest = await signUp('guest@example.com', 'Gustavo Guest');
    await richTrip(owner.id, guest.id);

    const res = await call('GET', '/api/users/me/export', { sub: owner.sub, env: kc.env, headers: owner.headers });
    expect(res.status).toBe(200);
    expect(res.body['version']).toBe(EXPORT_VERSION);
    expect(EXPORT_VERSION).toBe(8);
    const trip = (res.body['trips'] as Record<string, any>[])[0]!;

    expect(trip['transits']).toEqual([
      expect.objectContaining({
        mode: 'train', carrier: 'JR', number: 'N700', from_stop: 0, to_stop: 1, from_city: 'Tokyo', to_city: 'Kyoto',
        reference_code: 'ABC123', notes: 'window seat', price_minor: 1450000, price_currency: 'JPY',
      }),
    ]);
    expect(trip['transits'][0].depart_at).toContain('2026-03-02');
    expect(trip['budget']).toEqual({
      base_currency: 'EUR',
      expenses: [{ kind: 'actual', category: 'transport', description: 'Shinkansen', amount_minor: 1450000, currency: 'JPY', paid_on: '2026-03-02', transit: 0 }],
      exchange_rates: [{ currency: 'JPY', rate_e8: 620000, as_of: '2026-03-01' }],
    });
    expect(trip['collaborators']).toEqual([expect.objectContaining({ role: 'editor', status: 'accepted' })]);
    expect(trip['calendar_feed']).toEqual(expect.objectContaining({ enabled: true }));
  });

  it('never carries the calendar token, nor the name or e-mail of a collaborator, nor an id', async () => {
    const owner = await signUp('ana@example.com', 'Ana Owner');
    const guest = await signUp('guest@example.com', 'Gustavo Guest');
    await richTrip(owner.id, guest.id);
    const text = JSON.stringify((await call('GET', '/api/users/me/export', { sub: owner.sub, env: kc.env, headers: owner.headers })).body);
    for (const secret of [TOKEN, 'guest@example.com', 'Gustavo', guest.sub]) expect(text, secret).not.toContain(secret);
    for (const key of ['"id"', 'trip_id', 'user_id', 'invited_by', 'destination_id', 'token']) expect(text, key).not.toContain(key);
  });

  it('a trip without budget, legs, collaborators or calendar link has empty values, not missing keys', async () => {
    const owner = await signUp('ana@example.com', 'Ana Owner');
    await insertTrip(owner.id, { name: 'Plain' });
    const res = await call('GET', '/api/users/me/export', { sub: owner.sub, env: kc.env, headers: owner.headers });
    const trip = (res.body['trips'] as Record<string, any>[])[0]!;
    expect(trip['transits']).toEqual([]);
    expect(trip['budget']).toBeNull();
    expect(trip['collaborators']).toEqual([]);
    expect(trip['calendar_feed']).toBeNull();
  });

  it('a collaborator\'s own export does not contain the trip they were invited to', async () => {
    const owner = await signUp('ana@example.com', 'Ana Owner');
    const guest = await signUp('guest@example.com', 'Gustavo Guest');
    await richTrip(owner.id, guest.id);
    const res = await call('GET', '/api/users/me/export', { sub: guest.sub, env: kc.env, headers: guest.headers });
    expect(res.body['trips']).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain('Rich');
  });
});

describe('GET /api/users/me/export, version 3: invitation settings and block list', () => {
  it('has the defaults for a person who never touched the settings', async () => {
    const me = await signUp('ana@example.com', 'Ana Owner');
    const res = await call('GET', '/api/users/me/export', { sub: me.sub, env: kc.env, headers: me.headers });
    expect((res.body['account'] as Record<string, unknown>)['collaboration']).toEqual({ block_all_invitations: false, collab_emails: true, blocked_owners: [] });
  });

  it('has the switches and the blocked owners by display name only, never an e-mail, user id or block id', async () => {
    const owner = await signUp('ana@example.com', 'Ana Owner');
    const me = await signUp('guest@example.com', 'Gustavo Guest');
    await q(`UPDATE users SET block_all_invitations = true, collab_emails = false WHERE id = $1`, [me.id]);
    await q(`INSERT INTO invitation_blocks (user_id, blocked_user_id) VALUES ($1, $2)`, [me.id, owner.id]);
    const res = await call('GET', '/api/users/me/export', { sub: me.sub, env: kc.env, headers: me.headers });
    const collab = (res.body['account'] as Record<string, any>)['collaboration'];
    expect(collab.block_all_invitations).toBe(true);
    expect(collab.collab_emails).toBe(false);
    expect(collab.blocked_owners).toEqual([{ name: 'Ana Owner', blocked_at: expect.any(String) }]);
    const text = JSON.stringify(res.body);
    for (const secret of ['ana@example.com', owner.sub]) expect(text, secret).not.toContain(secret);
    for (const key of ['"id"', 'user_id', 'blocked_user_id']) expect(text, key).not.toContain(key);
  });

  it('the owner who was blocked does not see the block in their own export', async () => {
    const owner = await signUp('ana@example.com', 'Ana Owner');
    const me = await signUp('guest@example.com', 'Gustavo Guest');
    await q(`INSERT INTO invitation_blocks (user_id, blocked_user_id) VALUES ($1, $2)`, [me.id, owner.id]);
    const res = await call('GET', '/api/users/me/export', { sub: owner.sub, env: kc.env, headers: owner.headers });
    expect(JSON.stringify(res.body)).not.toContain('Gustavo');
    expect((res.body['account'] as Record<string, any>)['collaboration'].blocked_owners).toEqual([]);
  });
});

describe('GET /api/users/me/export, versions 6 and 7 (place bank, 0039, and the city of an idea, 0043)', () => {
  it('carries the ideas without a day of each of the owner\'s trips, oldest first, and `bank: []` for a trip without any', async () => {
    const owner = await signUp('ana@example.com', 'Ana Owner');
    const trip = await insertTrip(owner.id, { name: 'Ideas' });
    await insertTrip(owner.id, { name: 'Empty' });
    await q(`INSERT INTO bank_places (trip_id, name, lat, lng, notes, maps_url, created_at) VALUES
      ($1, 'Gion', 35.0037, 135.7788, 'Evening', 'https://maps.google.com/?q=Gion', now() - interval '1 hour'),
      ($1, 'Nanzen-ji', NULL, NULL, NULL, NULL, now())`, [trip.id]);
    const res = await call('GET', '/api/users/me/export', { sub: owner.sub, env: kc.env, headers: owner.headers });
    expect(res.status).toBe(200);
    expect(res.body['version']).toBe(EXPORT_VERSION);
    const trips = res.body['trips'] as Array<{ name: string; bank: unknown[] }>;
    expect(trips.find((t) => t.name === 'Ideas')!.bank).toEqual([
      { name: 'Gion', lat: 35.0037, lng: 135.7788, notes: 'Evening', maps_url: 'https://maps.google.com/?q=Gion', stop: null },
      { name: 'Nanzen-ji', lat: null, lng: null, notes: null, maps_url: null, stop: null },
    ]);
    expect(trips.find((t) => t.name === 'Empty')!.bank).toEqual([]);
    expect(JSON.stringify(res.body)).not.toMatch(/"trip_id"|"version":1\b/);
  });
});

describe('GET /api/users/me/export, version 7 (invitations, 0040)', () => {
  it('carries the address invitations and the invite links of the owner\'s trips, never the address nor the token', async () => {
    const owner = await signUp('ana@example.com', 'Ana Owner');
    const trip = await insertTrip(owner.id, { name: 'Shared' });
    await insertTrip(owner.id, { name: 'Alone' });
    await q(
      `INSERT INTO pending_email_invitations (trip_id, invited_by, email, role, expires_at, notified_at)
       VALUES ($1, $2, 'friend-of-ana@example.org', 'viewer', now() + interval '14 days', now())`,
      [trip.id, owner.id],
    );
    const made = await call('POST', `/api/trips/${trip.id}/invite-links`, { sub: owner.sub, env: kc.env, headers: owner.headers, body: { role: 'editor' } });
    expect(made.status).toBe(201);
    const token = (made.body['data'] as { token: string }).token;
    await call('DELETE', `/api/trips/${trip.id}/invite-links/${(made.body['data'] as { id: number }).id}`, { sub: owner.sub, env: kc.env, headers: owner.headers });

    const res = await call('GET', '/api/users/me/export', { sub: owner.sub, env: kc.env, headers: owner.headers });
    expect(res.status).toBe(200);
    expect(res.body['version']).toBe(EXPORT_VERSION);
    const trips = res.body['trips'] as Array<Record<string, any>>;
    const shared = trips.find((t) => t['name'] === 'Shared')!;
    expect(shared['email_invitations']).toEqual([
      { role: 'viewer', invited_at: expect.any(String), expires_at: expect.any(String), emailed_at: expect.any(String) },
    ]);
    expect(shared['invite_links']).toEqual([
      { role: 'editor', max_uses: 1, uses: 0, created_at: expect.any(String), expires_at: expect.any(String), revoked: true },
    ]);
    const alone = trips.find((t) => t['name'] === 'Alone')!;
    expect(alone['email_invitations']).toEqual([]);
    expect(alone['invite_links']).toEqual([]);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('friend-of-ana');
    expect(text).not.toContain(token);
    expect(text).not.toMatch(/token_hash|[0-9a-f]{64}/);
  });
});

describe('GET /api/users/me/export, version 7: the city of an idea (0043)', () => {
  it('says the index of its city in the trip\'s destinations, like a leg\'s from_stop', async () => {
    const owner = await signUp('ana@example.com', 'Ana Owner');
    const trip = await insertTrip(owner.id, { name: 'Kansai' });
    await q(`INSERT INTO destinations (trip_id, city_name, country, order_index) VALUES ($1, 'Kyoto', 'Japan', 0)`, [trip.id]);
    const osaka = (await q(`INSERT INTO destinations (trip_id, city_name, country, order_index) VALUES ($1, 'Osaka', 'Japan', 1) RETURNING id`, [trip.id])).rows[0] as { id: number };
    await q(`INSERT INTO bank_places (trip_id, name, destination_id) VALUES ($1, 'Dotonbori', $2)`, [trip.id, osaka.id]);
    const res = await call('GET', '/api/users/me/export', { sub: owner.sub, env: kc.env, headers: owner.headers });
    const trips = res.body['trips'] as Array<{ name: string; bank: Array<{ name: string; stop: number | null }> }>;
    expect(trips[0]!.bank).toMatchObject([{ name: 'Dotonbori', stop: 1 }]);
    expect(JSON.stringify(res.body)).not.toContain('destination_id');
  });
});

describe('GET /api/users/me/export, version 8: the address of a place (0044)', () => {
  it('carries each place\'s address as typed, and null for a place without one', async () => {
    const owner = await signUp('ana@example.com', 'Ana Owner');
    const trip = await insertTrip(owner.id, { name: 'Lisbon' });
    const dest = (await q(`INSERT INTO destinations (trip_id, city_name, country, order_index) VALUES ($1, 'Lisbon', 'Portugal', 0) RETURNING id`, [trip.id])).rows[0] as { id: number };
    const day = (await q(`INSERT INTO days (destination_id, date) VALUES ($1, '2027-05-01') RETURNING id`, [dest.id])).rows[0] as { id: number };
    await q(`INSERT INTO activities (day_id, name, address, order_index) VALUES ($1, 'Time Out Market', 'Av. 24 de Julho 49', 0), ($1, 'Belem', NULL, 1)`, [day.id]);
    const res = await call('GET', '/api/users/me/export', { sub: owner.sub, env: kc.env, headers: owner.headers });
    expect(res.body['version']).toBe(8);
    const trips = res.body['trips'] as Array<{ destinations: Array<{ days: Array<{ activities: Array<{ name: string; address: string | null }> }> }> }>;
    expect(trips[0]!.destinations[0]!.days[0]!.activities.map((a) => [a.name, a.address])).toEqual([
      ['Time Out Market', 'Av. 24 de Julho 49'],
      ['Belem', null],
    ]);
  });
});
