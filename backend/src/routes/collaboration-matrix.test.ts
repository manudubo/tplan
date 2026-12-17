import { readFileSync } from 'node:fs';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';

// Real routes + real Postgres; only JWT verification is faked (ARCH-03).
import { vi } from 'vitest';
vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

// Invitations may send a notice e-mail in the background (COLLAB-02): never open a connection from these tests.
vi.mock('../auth/otp-email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/otp-email')>()),
  deliverEmail: async () => {},
}));

import app from '../index';
import { closeDbPools } from '../db';
import { call, snapshotDb } from '../test-utils/app';
import {
  closeTestPool,
  insertActivity,
  insertBankPlace,
  insertDay,
  insertDestination,
  insertHotel,
  insertTrip,
  insertUser,
  resetDb,
  testPool,
} from '../test-utils/db';

// ---------------------------------------------------------------------------
// COLLAB-01: the role x action matrix for EVERY /api/trips route.
//
// Roles: owner, editor, viewer (accepted collaborators), pending (invited, not accepted yet), stranger
// (no relation), anonymous. The expectations below are written out by hand and deliberately do NOT import
// the permission table from the code under test.
//
// The last describe fails when a route is added to routes/trips.ts without being added here.
// ---------------------------------------------------------------------------

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

type Caller = 'owner' | 'editor' | 'viewer' | 'pending' | 'stranger';
type Need = 'read' | 'edit_content' | 'edit_trip' | 'share' | 'manage_collaborators' | 'delete_trip' | 'owner_data' | 'calendar';

/** Who may do what, written independently of backend/src/db/queries/access.ts. */
const MAY: Record<Caller, readonly Need[]> = {
  owner: ['read', 'edit_content', 'edit_trip', 'share', 'manage_collaborators', 'delete_trip', 'owner_data', 'calendar'],
  editor: ['read', 'edit_content'],
  viewer: ['read'],
  pending: [],
  stranger: [],
};

interface World {
  tripId: number;
  destId: number;
  dayId: number;
  day2Id: number;
  actId: number;
  act2Id: number;
  /** an idea in the trip's place bank (0039). */
  bankId: number;
  /** collaborators row of the pending invitee (the owner's target for PATCH / DELETE). */
  pendingRowId: number;
  /** collaborators row of the viewer. */
  viewerRowId: number;
  /** a trip of the owner that nobody collaborates on. */
  otherTripId: number;
  dest2Id: number;
  transitId: number;
  expenseId: number;
  /** a live invite link of the owner (0040). */
  linkId: number;
}

async function user(sub: string) {
  return insertUser({
    keycloak_id: sub,
    email: `${sub}@example.com`,
    name: sub,
    email_verified_at: new Date(),
  });
}

async function addCollaborator(tripId: number, userId: number, role: string, status: string, invitedBy: number) {
  const { rows } = await testPool().query(
    `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by, accepted_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, CASE WHEN $4 = 'accepted' THEN now() END, CASE WHEN $4 = 'pending' THEN now() + interval '14 days' END) RETURNING id`,
    [tripId, userId, role, status, invitedBy],
  );
  return rows[0].id as number;
}

async function world(): Promise<World> {
  const owner = await user('owner');
  const editor = await user('editor');
  const viewer = await user('viewer');
  const pending = await user('pending');
  await user('stranger');

  const trip = await insertTrip(owner.id);
  const dest = await insertDestination(trip.id);
  await insertHotel(dest.id);
  const day = await insertDay(dest.id);
  const day2 = await insertDay(dest.id, { date: '2026-03-02' });
  const act = await insertActivity(day.id, { order_index: 0 });
  const act2 = await insertActivity(day.id, { order_index: 1 });
  const bank = await insertBankPlace(trip.id);
  await testPool().query(
    `INSERT INTO trip_covers (trip_id, content_type, data, width, height, version) VALUES ($1, 'image/webp', $2, 640, 360, $3)`,
    [trip.id, Buffer.from(COVER_BYTES), '0123456789abcdef'],
  );
  await testPool().query(`UPDATE trips SET cover_version = '0123456789abcdef' WHERE id = $1`, [trip.id]);
  const other = await insertTrip(owner.id);
  const dest2 = await insertDestination(trip.id);
  const { rows: transitRows } = await testPool().query(
    `INSERT INTO transits (trip_id, from_destination_id, to_destination_id, mode, reference_code, price_minor, price_currency)
     VALUES ($1, $2, $3, 'train', 'PNR-SECRET', 7654321, 'JPY') RETURNING id`,
    [trip.id, dest.id, dest2.id],
  );
  await testPool().query(`INSERT INTO trip_budgets (trip_id, base_currency) VALUES ($1, 'EUR')`, [trip.id]);
  await testPool().query(`INSERT INTO trip_fx_rates (trip_id, currency, rate_e8, as_of) VALUES ($1, 'USD', 92000000, '2026-01-01')`, [trip.id]);
  const { rows: expenseRows } = await testPool().query(
    `INSERT INTO trip_expenses (trip_id, kind, category, description, amount_minor, currency, transit_id)
     VALUES ($1, 'planned', 'food', 'Ramen', 1500, 'EUR', $2) RETURNING id`,
    [trip.id, transitRows[0].id],
  );

  await addCollaborator(trip.id, editor.id, 'editor', 'accepted', owner.id);
  const viewerRowId = await addCollaborator(trip.id, viewer.id, 'viewer', 'accepted', owner.id);
  const pendingRowId = await addCollaborator(trip.id, pending.id, 'editor', 'pending', owner.id);
  const { rows: linkRows } = await testPool().query(
    `INSERT INTO trip_invite_links (trip_id, created_by, token_hash, role, expires_at)
     VALUES ($1, $2, repeat('ab', 32), 'viewer', now() + interval '14 days') RETURNING id`,
    [trip.id, owner.id],
  );

  return {
    tripId: trip.id,
    destId: dest.id,
    dayId: day.id,
    day2Id: day2.id,
    actId: act.id,
    act2Id: act2.id,
    bankId: bank.id,
    pendingRowId,
    viewerRowId,
    otherTripId: other.id,
    dest2Id: dest2.id,
    transitId: transitRows[0].id as number,
    expenseId: expenseRows[0].id as number,
    linkId: linkRows[0].id as number,
  };
}

interface Row {
  method: string;
  /** Express-style template exactly as Hono reports it in app.routes. */
  template: string;
  /** The permission the route needs, or 'self' for routes that are about the caller's own account. */
  needs: Need | 'self' | 'member';
  label?: string;
  body?: (w: World) => unknown;
  /** A write to a row that carries a version (COLLAB-02): it must say which one it saw, so the matrix sends `If-Match` (every row is at version 1). */
  guarded?: boolean;
  /** Status when allowed. */
  ok: number;
}

const COVER_BYTES = new Uint8Array(readFileSync(new URL('../test-utils/fixtures/cover.webp', import.meta.url).pathname));

const T = '/api/trips/:tripId';
const D = `${T}/destinations/:destId`;
const Y = `${D}/days/:dayId`;
const A = `${Y}/activities/:actId`;

const ROWS: Row[] = [
  // The caller's own account
  { method: 'GET', template: '/api/trips', needs: 'self', ok: 200 },
  { method: 'POST', template: '/api/trips', needs: 'self', ok: 201, body: () => ({ name: 'Mine' }) },
  { method: 'GET', template: '/api/trips/shared', needs: 'self', ok: 200 },
  { method: 'GET', template: '/api/trips/invitations', needs: 'self', ok: 200 },
  // Imports create a NEW trip owned by the caller: there is no cascade to resolve.
  { method: 'POST', template: '/api/trips/import', needs: 'self', ok: 201 },
  { method: 'POST', template: '/api/trips/invitations/:invitationId/accept', needs: 'self', ok: 200 },
  { method: 'POST', template: '/api/trips/invitations/:invitationId/decline', needs: 'self', ok: 200 },
  { method: 'POST', template: '/api/trips/invitations/:invitationId/block', needs: 'self', ok: 200 },
  { method: 'GET', template: '/api/trips/invitations/settings', needs: 'self', ok: 200 },
  { method: 'PUT', template: '/api/trips/invitations/settings', needs: 'self', ok: 200, body: () => ({ block_all: false }) },
  { method: 'DELETE', template: '/api/trips/invitations/blocks/:blockId', needs: 'self', ok: 200 },
  { method: 'GET', template: '/api/trips/transfers', needs: 'self', ok: 200 },
  // Joining with an invite link (0040): the token is the permission, the caller joins as themselves
  { method: 'POST', template: '/api/trips/invitations/link', needs: 'self', ok: 200 },
  { method: 'POST', template: '/api/trips/transfers/:tripId/accept', needs: 'self', ok: 200 },
  { method: 'POST', template: '/api/trips/transfers/:tripId/decline', needs: 'self', ok: 200 },
  // Trip
  { method: 'GET', template: T, needs: 'read', ok: 200 },
  { method: 'PATCH', template: T, needs: 'edit_trip', label: 'name', ok: 200, body: () => ({ name: 'Renamed' }) },
  { method: 'PATCH', template: T, needs: 'share', label: 'visibility', ok: 200, body: () => ({ is_public: true }) },
  { method: 'POST', template: `${T}/share/revoke`, needs: 'share', ok: 200 },
  { method: 'DELETE', template: T, needs: 'delete_trip', ok: 200 },
  // Destinations
  { method: 'GET', template: `${T}/destinations`, needs: 'read', ok: 200 },
  { method: 'POST', template: `${T}/destinations`, needs: 'edit_content', ok: 201, body: () => ({ city_name: 'Nara', country: 'Japan' }) },
  { method: 'PATCH', template: D, needs: 'edit_content', ok: 200, guarded: true, body: () => ({ city_name: 'Renamed' }) },
  { method: 'DELETE', template: D, needs: 'edit_content', guarded: true, ok: 200 },
  // Days
  { method: 'GET', template: `${D}/days`, needs: 'read', ok: 200 },
  { method: 'POST', template: `${D}/days`, needs: 'edit_content', ok: 201, body: () => ({ date: '2026-03-09' }) },
  { method: 'PATCH', template: Y, needs: 'edit_content', ok: 200, guarded: true, body: () => ({ label: 'Renamed' }) },
  { method: 'DELETE', template: Y, needs: 'edit_content', guarded: true, ok: 200 },
  // Activities
  { method: 'GET', template: `${Y}/activities`, needs: 'read', ok: 200 },
  { method: 'POST', template: `${Y}/activities`, needs: 'edit_content', ok: 201, body: () => ({ name: 'Temple' }) },
  { method: 'POST', template: `${Y}/activities/reorder`, needs: 'edit_content', ok: 200, guarded: true, body: (w) => ({ ordered_ids: [w.act2Id, w.actId] }) },
  { method: 'POST', template: `${A}/move`, needs: 'edit_content', ok: 200, body: (w) => ({ target_day_id: w.day2Id }) },
  { method: 'PATCH', template: A, needs: 'edit_content', ok: 200, guarded: true, body: () => ({ name: 'Renamed' }) },
  { method: 'DELETE', template: A, needs: 'edit_content', guarded: true, ok: 200 },
  // Place bank (0039): every member reads it, the content writers add, edit, remove and schedule, and give a place back (0043)
  { method: 'GET', template: `${T}/bank`, needs: 'read', ok: 200 },
  { method: 'POST', template: `${T}/bank`, needs: 'edit_content', ok: 201, body: () => ({ name: 'Nanzen-ji' }) },
  { method: 'PATCH', template: `${T}/bank/:bankId`, needs: 'edit_content', guarded: true, ok: 200, body: () => ({ name: 'Renamed' }) },
  { method: 'DELETE', template: `${T}/bank/:bankId`, needs: 'edit_content', guarded: true, ok: 200 },
  { method: 'POST', template: `${T}/bank/:bankId/schedule`, needs: 'edit_content', guarded: true, ok: 200, body: (w) => ({ day_id: w.day2Id }) },
  { method: 'POST', template: `${A}/to-bank`, needs: 'edit_content', guarded: true, ok: 200 },
  // Hotel
  { method: 'GET', template: `${D}/hotel`, needs: 'read', ok: 200 },
  { method: 'PUT', template: `${D}/hotel`, needs: 'edit_content', ok: 200, guarded: true, body: () => ({ name: 'Ryokan' }) },
  { method: 'DELETE', template: `${D}/hotel`, needs: 'edit_content', guarded: true, ok: 200 },
  // Transit legs (TRANSIT-01): read for every role, writes are content
  { method: 'GET', template: `${T}/transits`, needs: 'read', ok: 200 },
  { method: 'POST', template: `${T}/transits`, needs: 'edit_content', ok: 201, body: (w) => ({ from_destination_id: w.destId, to_destination_id: w.dest2Id, mode: 'bus' }) },
  { method: 'PATCH', template: `${T}/transits/:transitId`, needs: 'edit_content', ok: 200, guarded: true, body: () => ({ carrier: 'JR' }) },
  { method: 'DELETE', template: `${T}/transits/:transitId`, needs: 'edit_content', guarded: true, ok: 200 },
  // Budget (BUDGET-01): the owner's private data
  { method: 'GET', template: `${T}/budget`, needs: 'owner_data', ok: 200 },
  { method: 'PUT', template: `${T}/budget`, needs: 'owner_data', ok: 200, body: () => ({ base_currency: 'EUR' }) },
  { method: 'PUT', template: `${T}/budget/rates/:currency`, needs: 'owner_data', ok: 200, body: () => ({ rate_e8: 91000000, as_of: '2026-02-01' }) },
  { method: 'DELETE', template: `${T}/budget/rates/:currency`, needs: 'owner_data', ok: 200 },
  { method: 'GET', template: `${T}/expenses`, needs: 'owner_data', ok: 200 },
  { method: 'POST', template: `${T}/expenses`, needs: 'owner_data', ok: 201, body: () => ({ kind: 'planned', category: 'food', description: 'Sushi', amount_minor: 2000, currency: 'EUR' }) },
  { method: 'PATCH', template: `${T}/expenses/:expenseId`, needs: 'owner_data', ok: 200, body: () => ({ description: 'Renamed' }) },
  { method: 'DELETE', template: `${T}/expenses/:expenseId`, needs: 'owner_data', ok: 200 },
  // Calendar subscription link (EXPORT-02): holding the link shows the whole plan, so it is the owner's alone
  { method: 'GET', template: `${T}/calendar`, needs: 'calendar', ok: 200 },
  { method: 'POST', template: `${T}/calendar`, needs: 'calendar', ok: 201 },
  { method: 'POST', template: `${T}/calendar/reset`, needs: 'calendar', ok: 200 },
  { method: 'DELETE', template: `${T}/calendar`, needs: 'calendar', ok: 200 },
  // The uploaded cover picture (0033): everyone on the trip reads it, only the owner changes it
  { method: 'GET', template: `${T}/cover`, needs: 'read', ok: 200 },
  { method: 'PUT', template: `${T}/cover`, needs: 'edit_trip', ok: 200, body: () => COVER_BYTES },
  { method: 'DELETE', template: `${T}/cover`, needs: 'edit_trip', ok: 200 },
  // Collaborators
  { method: 'GET', template: `${T}/collaborators`, needs: 'read', ok: 200 },
  { method: 'POST', template: `${T}/collaborators`, needs: 'manage_collaborators', ok: 202, body: () => ({ email: 'nobody@example.com', role: 'viewer' }) },
  { method: 'PATCH', template: `${T}/collaborators/:collaboratorId`, needs: 'manage_collaborators', ok: 200, body: () => ({ role: 'viewer' }) },
  { method: 'POST', template: `${T}/collaborators/:collaboratorId/resend`, needs: 'manage_collaborators', ok: 200 },
  { method: 'POST', template: `${T}/transfer`, needs: 'manage_collaborators', ok: 201, body: (w) => ({ collaborator_id: w.viewerRowId }) },
  { method: 'DELETE', template: `${T}/transfer`, needs: 'manage_collaborators', ok: 200 },
  { method: 'DELETE', template: `${T}/collaborators/:collaboratorId`, needs: 'manage_collaborators', ok: 200 },
  { method: 'DELETE', template: `${T}/membership`, needs: 'member', ok: 200 },
  // Invite links (0040): whoever holds one joins, so making, listing and revoking them is the owner's alone
  { method: 'GET', template: `${T}/invite-links`, needs: 'manage_collaborators', ok: 200 },
  { method: 'POST', template: `${T}/invite-links`, needs: 'manage_collaborators', ok: 201, body: () => ({ role: 'viewer' }) },
  { method: 'DELETE', template: `${T}/invite-links/:linkId`, needs: 'manage_collaborators', ok: 200 },
];

function fill(template: string, w: World, tripId = w.tripId): string {
  return template
    .replace(':tripId', String(tripId))
    .replace(':destId', String(w.destId))
    .replace(':dayId', String(w.dayId))
    .replace(':actId', String(w.actId))
    .replace(':bankId', String(w.bankId))
    .replace(':transitId', String(w.transitId))
    .replace(':expenseId', String(w.expenseId))
    .replace(':currency', 'USD')
    .replace(':linkId', String(w.linkId))
    .replace(':collaboratorId', String(w.pendingRowId))
    .replace(':invitationId', String(w.pendingRowId));
}

const MISSING_TRIP = 999_999;
const saw = (row: Row): { headers?: Record<string, string> } => (row.guarded ? { headers: { 'If-Match': '"1"' } } : {});
const tripRows = ROWS.filter((r) => r.needs !== 'self');
const name = (r: Row) => `${r.method} ${r.template}${r.label ? ` (${r.label})` : ''}`;

describe('role x action matrix over every /api/trips route (COLLAB-01)', () => {
  describe.each(tripRows.map((r) => [name(r), r] as const))('%s', (_n, row) => {
    it('401 without authentication, nothing written', async () => {
      const w = await world();
      const before = await snapshotDb();
      const res = await call(row.method, fill(row.template, w), { body: row.body?.(w) });
      expect(res.status).toBe(401);
      expect(await snapshotDb()).toBe(before);
    });

    it.each(['owner', 'editor', 'viewer'] as Caller[])('%s', async (caller) => {
      const w = await world();
      const before = await snapshotDb();
      const res = await call(row.method, fill(row.template, w), { sub: caller, body: row.body?.(w), ...saw(row) });

      if (row.needs === 'member') {
        // Leaving is for collaborators; the owner has nothing to leave.
        if (caller === 'owner') {
          expect(res.status).toBe(403);
          expect(res.body['code']).toBe('owner_cannot_leave');
          expect(await snapshotDb()).toBe(before);
        } else {
          expect(res.status).toBe(row.ok);
        }
        return;
      }

      if (MAY[caller].includes(row.needs as Need)) {
        expect(res.status, JSON.stringify(res.body)).toBe(row.ok);
      } else {
        // A member knows the trip exists: 403, with a code the UI can show, and no write.
        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(res.body).toMatchObject({ success: false, code: 'insufficient_role', role: caller });
        expect(await snapshotDb()).toBe(before);
      }
    });

    // SEC-22: no role at all is indistinguishable from "does not exist".
    it.each(['pending', 'stranger'] as Caller[])('%s: 404 identical to a missing trip, nothing written', async (caller) => {
      const w = await world();
      const before = await snapshotDb();
      const res = await call(row.method, fill(row.template, w), { sub: caller, body: row.body?.(w), ...saw(row) });
      const missing = await call(row.method, fill(row.template, w, MISSING_TRIP), { sub: caller, body: row.body?.(w), ...saw(row) });
      expect(res.status).toBe(404);
      expect(res.body).toEqual(missing.body);
      expect(await snapshotDb()).toBe(before);
    });

    it("an editor or viewer of ANOTHER trip gets 404 here (a role is per trip)", async () => {
      const w = await world();
      const before = await snapshotDb();
      // `editor` collaborates on tripId only; otherTripId is the owner's second trip.
      const res = await call(row.method, fill(row.template, w, w.otherTripId), { sub: 'editor', body: row.body?.(w), ...saw(row) });
      expect(res.status).toBe(404);
      expect(await snapshotDb()).toBe(before);
    });
  });
});

describe('guarded writes without If-Match (COLLAB-02)', () => {
  // The matrix above sends the version. Here the same routes do not: two writers exist (the world has an editor), so the
  // editor AND the owner must say what they saw, a viewer still gets the role answer first, nothing is ever written.
  const guarded = ROWS.filter((r) => r.guarded);

  it('names the fifteen guarded routes (five saves, since SV-02 the five deletes of the same rows, since SV-04 the reorder, since 0039 the removal and the scheduling of an idea, since 0043 the edit of an idea and the way back to the bank)', () => {
    expect(guarded.map((r) => `${r.method} ${r.template}`)).toHaveLength(15);
  });

  describe.each(guarded.map((r) => [name(r), r] as const))('%s', (_n, row) => {
    it.each(['owner', 'editor'] as Caller[])('%s: 428 precondition_required, nothing written', async (caller) => {
      const w = await world();
      const before = await snapshotDb();
      const res = await call(row.method, fill(row.template, w), { sub: caller, body: row.body?.(w) });
      expect(res.status, JSON.stringify(res.body)).toBe(428);
      expect(res.body).toMatchObject({ code: 'precondition_required' });
      expect(await snapshotDb()).toBe(before);
    });

    it('viewer: 403 insufficient_role (the role answer comes before the precondition)', async () => {
      const w = await world();
      const res = await call(row.method, fill(row.template, w), { sub: 'viewer', body: row.body?.(w) });
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'insufficient_role' });
    });
  });
});

describe('every /api/trips route is in the matrix (COLLAB-01)', () => {
  const real = new Set<string>();
  for (const r of app.routes) {
    if (r.method === 'ALL' || r.path.includes('*') || !r.path.startsWith('/api/trips')) continue;
    real.add(`${r.method} ${r.path}`);
  }

  it('finds the trips router', () => {
    expect(real.size).toBeGreaterThan(30);
  });

  it('no route exists that the matrix does not name (add new routes to ROWS with the permission they need)', () => {
    const named = new Set(ROWS.map((r) => `${r.method} ${r.template}`));
    expect([...real].filter((k) => !named.has(k)).sort()).toEqual([]);
  });

  it('the matrix names no route that no longer exists', () => {
    expect([...new Set(ROWS.map((r) => `${r.method} ${r.template}`))].filter((k) => !real.has(k)).sort()).toEqual([]);
  });
});

describe('private data never reaches a collaborator (COLLAB-01)', () => {
  it('GET /api/trips/:id: no public slug, no booking reference, no budget for editor and viewer; the owner keeps them', async () => {
    const w = await world();
    await call('PATCH', `/api/trips/${w.tripId}`, { sub: 'owner', body: { is_public: true } });
    const owner = (await call('GET', `/api/trips/${w.tripId}`, { sub: 'owner' })).body['data'] as Record<string, unknown>;
    expect(typeof owner['public_slug']).toBe('string');
    expect(JSON.stringify(owner['transits'])).toContain('PNR-SECRET');
    expect(JSON.stringify(owner['transits'])).toContain('7654321');
    for (const sub of ['editor', 'viewer']) {
      const res = await call('GET', `/api/trips/${w.tripId}`, { sub });
      const text = JSON.stringify(res.body);
      expect(res.status).toBe(200);
      expect((res.body['data'] as Record<string, unknown>)['public_slug']).toBeNull();
      expect(text).not.toContain(String(owner['public_slug']));
      expect(text).not.toContain('PNR-SECRET');
      expect(text).not.toContain('reference_code');
      expect(text).not.toMatch(/price_minor|price_currency|7654321/);
      expect(text).not.toMatch(/budget|expense|Ramen|base_currency/i);
      expect((res.body['data'] as { transits: unknown[] }).transits).toHaveLength(1);
    }
  });

  it('GET transits strips the booking reference and the price for collaborators; an editor cannot write either', async () => {
    const w = await world();
    const list = await call('GET', `/api/trips/${w.tripId}/transits`, { sub: 'viewer' });
    expect(JSON.stringify(list.body)).not.toContain('PNR-SECRET');
    expect(JSON.stringify(list.body)).not.toMatch(/price_minor|price_currency|7654321/);
    const priced = await call('PATCH', `/api/trips/${w.tripId}/transits/${w.transitId}`, {
      sub: 'editor',
      body: { carrier: 'JR', price_minor: 1, price_currency: 'EUR' },
      headers: { 'If-Match': '"1"' },
    });
    expect(priced.status).toBe(200);
    expect(JSON.stringify(priced.body)).not.toMatch(/price_minor|price_currency|7654321/);
    const { rows: stored } = await testPool().query('SELECT price_minor::int AS p, price_currency AS c FROM transits WHERE id = $1', [w.transitId]);
    expect(stored[0]).toEqual({ p: 7654321, c: 'JPY' });
    await testPool().query('UPDATE transits SET version = 1 WHERE id = $1', [w.transitId]);
    const createdPriced = await call('POST', `/api/trips/${w.tripId}/transits`, {
      sub: 'editor',
      body: { from_destination_id: w.destId, to_destination_id: w.dest2Id, mode: 'bus', price_minor: 99, price_currency: 'EUR' },
    });
    expect(createdPriced.status).toBe(201);
    const { rows: priceless } = await testPool().query('SELECT count(*)::int AS n FROM transits WHERE price_minor = 99');
    expect(priceless[0].n).toBe(0);
    const patched = await call('PATCH', `/api/trips/${w.tripId}/transits/${w.transitId}`, {
      sub: 'editor',
      body: { carrier: 'JR', reference_code: 'EDITOR-WROTE' },
      headers: { 'If-Match': '"1"' },
    });
    expect(patched.status).toBe(200);
    expect(JSON.stringify(patched.body)).not.toMatch(/reference_code|PNR-SECRET|EDITOR-WROTE/);
    const { rows } = await testPool().query('SELECT carrier, reference_code FROM transits WHERE id = $1', [w.transitId]);
    expect(rows[0]).toEqual({ carrier: 'JR', reference_code: 'PNR-SECRET' });
    const created = await call('POST', `/api/trips/${w.tripId}/transits`, {
      sub: 'editor',
      body: { from_destination_id: w.destId, to_destination_id: w.dest2Id, mode: 'car', reference_code: 'EDITOR-NEW' },
    });
    expect(created.status).toBe(201);
    const { rows: all } = await testPool().query(`SELECT count(*)::int AS n FROM transits WHERE reference_code = 'EDITOR-NEW'`);
    expect(all[0].n).toBe(0);
  });

  it('the public page carries no budget and no booking reference', async () => {
    const w = await world();
    const shared = await call('PATCH', `/api/trips/${w.tripId}`, { sub: 'owner', body: { is_public: true } });
    const slug = (shared.body['data'] as { public_slug: string }).public_slug;
    const pub = JSON.stringify((await call('GET', `/api/public/trips/${slug}`)).body);
    expect(pub).not.toMatch(/PNR-SECRET|reference_code|Ramen|base_currency|user_id|price_minor|7654321|transit_id/);
  });
});
