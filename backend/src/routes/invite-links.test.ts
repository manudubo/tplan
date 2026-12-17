import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));
const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string }> }));
vi.mock('../auth/otp-email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/otp-email')>()),
  deliverEmail: async (_cfg: unknown, to: string, subject: string) => void mail.sent.push({ to, subject }),
}));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertTrip, insertUser, resetDb, testDb, testPool } from '../test-utils/db';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { __settleCollabNoticesForTests } from '../auth/collab-notice';
import { eraseAccountData, fenceAccount } from '../account/deletion';
import { acceptTransfer, proposeTransfer } from '../db/queries/transfers';
import { hashInviteToken, INVITE_LINK_LIMITS, joinWithInviteLink } from '../db/queries/invite-links';
import { COLLABORATOR_LIMITS } from '../db/queries/collaborators';

// Invite links (docs/design/INVITATIONS.md, migration 0040). Real routes and Postgres.

const db = () => testDb() as unknown as Parameters<typeof joinWithInviteLink>[0];
const q = async (sql: string, params: unknown[] = []) => (await testPool().query(sql, params)).rows;

beforeEach(async () => {
  await resetDb();
  mail.sent = [];
  __resetRateLimitsForTests();
  __setRateLimitingEnabledForTests(false);
});
afterEach(() => __setRateLimitingEnabledForTests(false));
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

async function user(sub: string) {
  return insertUser({ keycloak_id: sub, email: `${sub}@example.com`, name: sub, email_verified_at: new Date() });
}

/** owner's trip with an accepted editor and an accepted viewer, and a stranger. */
async function world() {
  const owner = await user('owner');
  const editor = await user('editor');
  const viewer = await user('viewer');
  await user('stranger');
  const trip = await insertTrip(owner.id, { name: 'Lisboa' });
  await q(
    `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status, accepted_at)
     VALUES ($1, $2, 'editor', $4, 'accepted', now()), ($1, $3, 'viewer', $4, 'accepted', now())`,
    [trip.id, editor.id, viewer.id, owner.id],
  );
  return { owner, editor, viewer, trip };
}

const create = (tripId: number, body: Record<string, unknown> = { role: 'editor' }, sub = 'owner') =>
  call('POST', `/api/trips/${tripId}/invite-links`, { sub, body });
const list = (tripId: number, sub = 'owner') => call('GET', `/api/trips/${tripId}/invite-links`, { sub });
const revoke = (tripId: number, id: number, sub = 'owner') => call('DELETE', `/api/trips/${tripId}/invite-links/${id}`, { sub });
const join = (token: string, sub: string) => call('POST', '/api/trips/invitations/link', { sub, body: { token } });
const tokenOf = (res: { body: Record<string, unknown> }) => (res.body['data'] as { token: string }).token;
const idOf = (res: { body: Record<string, unknown> }) => (res.body['data'] as { id: number }).id;

describe('who may manage invite links', () => {
  it('the owner lists, creates and revokes; an editor or a viewer gets 403; a stranger gets 404', async () => {
    const { trip } = await world();
    const made = await create(trip.id);
    expect(made.status).toBe(201);
    for (const sub of ['editor', 'viewer']) {
      expect((await list(trip.id, sub)).status).toBe(403);
      expect((await create(trip.id, { role: 'viewer' }, sub)).status).toBe(403);
      const r = await revoke(trip.id, idOf(made), sub);
      expect(r.status).toBe(403);
      expect(r.body['code']).toBe('insufficient_role');
    }
    expect((await list(trip.id, 'stranger')).status).toBe(404);
    expect((await create(trip.id, { role: 'viewer' }, 'stranger')).status).toBe(404);
    expect((await revoke(trip.id, idOf(made), 'stranger')).status).toBe(404);
    expect((await list(trip.id)).body['data']).toHaveLength(1);
    expect((await revoke(trip.id, idOf(made))).status).toBe(200);
    expect((await list(trip.id)).body['data']).toEqual([]);
    expect(await q('SELECT count(*)::int AS n FROM trip_invite_links')).toEqual([{ n: 1 }]);
  });
});

describe('creating a link', () => {
  it('defaults: 14 days, one use for an editor link, no limit for a viewer link; the token is shown once and only its hash is kept', async () => {
    const { trip } = await world();
    const ed = await create(trip.id, { role: 'editor' });
    expect(ed.headers.get('cache-control')).toBe('no-store');
    expect(ed.headers.get('location')).toMatch(new RegExp(`/api/trips/${trip.id}/invite-links/\\d+$`));
    const data = ed.body['data'] as { token: string; role: string; max_uses: number | null; uses: number; expires_at: string; created_at: string };
    expect(data.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(data).toMatchObject({ role: 'editor', max_uses: 1, uses: 0 });
    const days = (Date.parse(data.expires_at) - Date.parse(data.created_at)) / 86_400_000;
    expect(days).toBeCloseTo(14, 3);
    const vw = await create(trip.id, { role: 'viewer' });
    expect(vw.body['data']).toMatchObject({ role: 'viewer', max_uses: null });
    const stored = await q('SELECT token_hash FROM trip_invite_links ORDER BY id');
    expect(stored[0].token_hash).toBe(await hashInviteToken(data.token));
    expect(JSON.stringify(stored)).not.toContain(data.token);
    // The list never carries a token.
    const listed = await list(trip.id);
    expect(JSON.stringify(listed.body)).not.toContain(data.token);
    expect((listed.body['data'] as Array<Record<string, unknown>>).every((l) => !('token' in l) && !('token_hash' in l))).toBe(true);
  });

  it('takes a chosen limit and lifetime, null for no limit, and refuses what is out of range (422)', async () => {
    const { trip } = await world();
    expect((await create(trip.id, { role: 'editor', max_uses: null })).body['data']).toMatchObject({ max_uses: null });
    const five = await create(trip.id, { role: 'viewer', max_uses: 5, expires_in_days: 3 });
    const d = five.body['data'] as { max_uses: number; expires_at: string; created_at: string };
    expect(d.max_uses).toBe(5);
    expect((Date.parse(d.expires_at) - Date.parse(d.created_at)) / 86_400_000).toBeCloseTo(3, 3);
    for (const bad of [
      { role: 'owner' },
      { role: 'editor', max_uses: 0 },
      { role: 'editor', max_uses: 51 },
      { role: 'editor', expires_in_days: 31 },
      { role: 'editor', expires_in_days: 0 },
      { role: 'editor', token: 'x' },
      {},
    ]) {
      expect((await create(trip.id, bad)).status).toBe(422);
    }
  });

  it(`a trip has at most ${INVITE_LINK_LIMITS.perTrip} live links (409 invite_link_limit); a revoked one frees a place`, async () => {
    const { trip } = await world();
    const ids: number[] = [];
    for (let i = 0; i < INVITE_LINK_LIMITS.perTrip; i++) ids.push(idOf(await create(trip.id, { role: 'viewer' })));
    const over = await create(trip.id, { role: 'viewer' });
    expect(over.status).toBe(409);
    expect(over.body).toMatchObject({ code: 'invite_link_limit', maximum: INVITE_LINK_LIMITS.perTrip });
    await revoke(trip.id, ids[0]!);
    expect((await create(trip.id, { role: 'viewer' })).status).toBe(201);
  });
});

describe('joining with a link', () => {
  it('signed in, joins the trip with the link role, counts one use, and the owner gets the "accepted" e-mail', async () => {
    const { trip } = await world();
    const friend = await user('friend');
    const token = tokenOf(await create(trip.id, { role: 'editor' }));
    const res = await join(token, 'friend');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body['data']).toEqual({ trip_id: trip.id, role: 'editor', joined: true });
    expect(await q('SELECT role, status, expires_at FROM trip_collaborators WHERE user_id = $1', [friend.id])).toEqual([
      { role: 'editor', status: 'accepted', expires_at: null },
    ]);
    expect(await q('SELECT uses FROM trip_invite_links')).toEqual([{ uses: 1 }]);
    // The trip opens for them now.
    expect((await call('GET', `/api/trips/${trip.id}`, { sub: 'friend' })).status).toBe(200);
    await __settleCollabNoticesForTests();
    expect(mail.sent.map((m) => m.to)).toEqual(['owner@example.com']);
  });

  it('the owner, or somebody already on the trip, keeps their place: joined false, no use counted, role unchanged', async () => {
    const { trip } = await world();
    const token = tokenOf(await create(trip.id, { role: 'editor', max_uses: 3 }));
    expect((await join(token, 'owner')).body['data']).toEqual({ trip_id: trip.id, role: 'owner', joined: false });
    expect((await join(token, 'viewer')).body['data']).toEqual({ trip_id: trip.id, role: 'viewer', joined: false });
    expect(await q('SELECT uses FROM trip_invite_links')).toEqual([{ uses: 0 }]);
  });

  it('a pending invitation of the caller becomes the membership with the link role', async () => {
    const { trip, owner } = await world();
    const friend = await user('friend');
    await q(`INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, expires_at) VALUES ($1, $2, 'viewer', $3, now() + interval '1 day')`, [
      trip.id, friend.id, owner.id,
    ]);
    const token = tokenOf(await create(trip.id, { role: 'editor' }));
    expect((await join(token, 'friend')).body['data']).toMatchObject({ role: 'editor', joined: true });
    expect(await q('SELECT role, status FROM trip_collaborators WHERE user_id = $1', [friend.id])).toEqual([{ role: 'editor', status: 'accepted' }]);
  });

  it('max uses: a one-use link lets one person in, the next one reads 410 used_up', async () => {
    const { trip } = await world();
    await user('a');
    await user('b');
    const token = tokenOf(await create(trip.id, { role: 'editor' }));
    expect((await join(token, 'a')).status).toBe(200);
    const second = await join(token, 'b');
    expect(second.status).toBe(410);
    expect(second.body).toMatchObject({ code: 'invite_link_gone', reason: 'used_up' });
    // And it leaves the owner's list of live links.
    expect((await list(trip.id)).body['data']).toEqual([]);
  });

  it('two people opening a one-use link at the same moment: exactly one joins', async () => {
    const { trip } = await world();
    const people = await Promise.all(['p1', 'p2', 'p3', 'p4'].map((s) => user(s)));
    const token = tokenOf(await create(trip.id, { role: 'editor' }));
    const outcomes = await Promise.all(people.map((p) => joinWithInviteLink(db(), token, p.id)));
    expect(outcomes.filter((o) => o.kind === 'joined')).toHaveLength(1);
    expect(outcomes.filter((o) => o.kind === 'gone')).toHaveLength(3);
    expect(await q('SELECT uses, max_uses FROM trip_invite_links')).toEqual([{ uses: 1, max_uses: 1 }]);
  });

  it('a revoked link reads 410 revoked, an expired one 410 expired, an unknown one 404, a malformed one 422', async () => {
    const { trip } = await world();
    await user('friend');
    const r = await create(trip.id, { role: 'viewer' });
    await revoke(trip.id, idOf(r));
    expect((await join(tokenOf(r), 'friend')).body).toMatchObject({ status: 410, code: 'invite_link_gone', reason: 'revoked' });
    const e = await create(trip.id, { role: 'viewer' });
    await q(`UPDATE trip_invite_links SET created_at = now() - interval '20 days', expires_at = now() - interval '1 second' WHERE id = $1`, [idOf(e)]);
    expect((await join(tokenOf(e), 'friend')).body).toMatchObject({ status: 410, code: 'invite_link_gone', reason: 'expired' });
    expect((await join('A'.repeat(43), 'friend')).status).toBe(404);
    expect((await join('short', 'friend')).status).toBe(422);
    expect((await call('POST', '/api/trips/invitations/link', { sub: 'friend', body: { token: 'A'.repeat(43), role: 'editor' } })).status).toBe(422);
    expect(await q(`SELECT count(*)::int AS n FROM trip_collaborators WHERE status = 'accepted'`)).toEqual([{ n: 2 }]);
  });

  it(`a full trip (${COLLABORATOR_LIMITS.perTrip} people and invitations) answers 409 collaborator_limit and counts no use`, async () => {
    const { trip, owner } = await world();
    for (let i = 0; i < COLLABORATOR_LIMITS.perTrip - 2; i++) {
      await q(`INSERT INTO pending_email_invitations (trip_id, invited_by, email, role, expires_at) VALUES ($1, $2, $3, 'viewer', now() + interval '1 day')`, [
        trip.id, owner.id, `p${i}@example.com`,
      ]);
    }
    await user('late');
    const token = tokenOf(await create(trip.id, { role: 'viewer' }));
    const res = await join(token, 'late');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'collaborator_limit', limit: 'trip_members', maximum: COLLABORATOR_LIMITS.perTrip });
    expect(await q('SELECT uses FROM trip_invite_links')).toEqual([{ uses: 0 }]);
  });

  it('a signed-out request is 401; the link alone grants nothing', async () => {
    const { trip } = await world();
    const token = tokenOf(await create(trip.id, { role: 'editor' }));
    expect((await call('POST', '/api/trips/invitations/link', { body: { token } })).status).toBe(401);
    expect(await q('SELECT uses FROM trip_invite_links')).toEqual([{ uses: 0 }]);
  });
});

describe('links do not outlive their owner', () => {
  it('handing the trip over deletes its links, so a link of the former owner no longer opens anything', async () => {
    const { trip, owner, editor } = await world();
    const token = tokenOf(await create(trip.id, { role: 'viewer' }));
    const [row] = await q('SELECT id FROM trip_collaborators WHERE user_id = $1', [editor.id]);
    expect(await proposeTransfer(db(), { tripId: trip.id, ownerId: owner.id, collaboratorId: row.id })).toBeTruthy();
    expect(await acceptTransfer(db(), trip.id, editor.id)).toBe(true);
    expect(await q('SELECT count(*)::int AS n FROM trip_invite_links')).toEqual([{ n: 0 }]);
    await user('friend');
    expect((await join(token, 'friend')).status).toBe(404);
  });

  it('deleting the account of the person who made them erases them (with their trips)', async () => {
    const { trip, owner } = await world();
    await create(trip.id, { role: 'viewer' });
    const fenced = await fenceAccount(db(), owner.id);
    await eraseAccountData({}, db(), fenced!);
    expect(await q('SELECT count(*)::int AS n FROM trip_invite_links')).toEqual([{ n: 0 }]);
  });
});

describe('rate limits', () => {
  it('creating: 10 a day per trip, counted only after the owner check, so nobody else can spend them', async () => {
    const { trip } = await world();
    __setRateLimitingEnabledForTests(true);
    for (let i = 0; i < 5; i++) expect((await create(trip.id, { role: 'viewer' }, 'editor')).status).toBe(403);
    for (let i = 0; i < 10; i++) expect((await create(trip.id, { role: 'viewer' })).status).toBe(201);
    const over = await create(trip.id, { role: 'viewer' });
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toMatch(/^\d+$/);
  });

  it('joining: 20 attempts an hour per person, unknown tokens included (no guessing)', async () => {
    await world();
    await user('guesser');
    __setRateLimitingEnabledForTests(true);
    for (let i = 0; i < 20; i++) expect((await join(`${'B'.repeat(40)}${String(i).padStart(3, '0')}`, 'guesser')).status).toBe(404);
    expect((await join('C'.repeat(43), 'guesser')).status).toBe(429);
  });
});
