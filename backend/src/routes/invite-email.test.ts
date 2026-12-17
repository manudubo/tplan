import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

// The invitation mails go out through deliverEmail: record what it is given instead of opening a connection.
const mail = vi.hoisted(() => ({ sent: [] as Array<{ to: string; subject: string; text: string; html: string }>, fail: false }));
vi.mock('../auth/otp-email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/otp-email')>()),
  deliverEmail: async (_cfg: unknown, to: string, subject: string, text: string, html: string) => {
    if (mail.fail) throw new Error(`smtp down for ${to}`);
    mail.sent.push({ to, subject, text, html });
  },
}));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertTrip, insertUser, resetDb, testEnv, testPool } from '../test-utils/db';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { __settleCollabNoticesForTests } from '../auth/collab-notice';
import { setMinLogLevel } from '../observability/logger';
import { EMAIL_CAPS } from '../db/queries/collab-notices';
import { inviteEmailEnabled } from '../config/invite-email';

// Invitations that reach people (docs/design/INVITATIONS.md, owner decision of 2026-12-17), behind INVITE_EMAIL_ENABLED.
// Real routes and Postgres, recorded transport.

const ON = testEnv({ INVITE_EMAIL_ENABLED: 'true' });
const OFF = testEnv();

let logs: string[];
beforeEach(async () => {
  await resetDb();
  mail.sent = [];
  mail.fail = false;
  logs = [];
  const keep = (...a: unknown[]) => void logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  vi.spyOn(console, 'warn').mockImplementation(keep);
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.spyOn(console, 'log').mockImplementation(keep);
  vi.spyOn(console, 'info').mockImplementation(keep);
  __resetRateLimitsForTests();
  __setRateLimitingEnabledForTests(false);
  setMinLogLevel('info');
});
afterEach(() => {
  setMinLogLevel(process.env.TEST_LOG_LEVEL ?? 'warn');
  __setRateLimitingEnabledForTests(false);
  vi.restoreAllMocks();
});
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

async function user(sub: string, verified = true) {
  return insertUser({ keycloak_id: sub, email: `${sub}@example.com`, name: sub, email_verified_at: verified ? new Date() : null });
}

async function world() {
  const owner = await user('owner');
  const trip = await insertTrip(owner.id, { name: 'Lisboa 2027' });
  return { owner, trip };
}

const invite = (tripId: number, email: string, opts: { sub?: string; env?: typeof ON; role?: string; headers?: Record<string, string> } = {}) =>
  call('POST', `/api/trips/${tripId}/collaborators`, {
    sub: opts.sub ?? 'owner',
    body: { email, role: opts.role ?? 'editor' },
    env: opts.env ?? ON,
    headers: opts.headers ?? {},
  });
const settle = () => __settleCollabNoticesForTests();
const rows = async (sql: string, params: unknown[] = []) => (await testPool().query(sql, params)).rows;

describe('the switch INVITE_EMAIL_ENABLED', () => {
  it('is off unless "true" or "1"', () => {
    expect(inviteEmailEnabled(undefined)).toBe(false);
    expect(inviteEmailEnabled({})).toBe(false);
    expect(inviteEmailEnabled({ INVITE_EMAIL_ENABLED: 'yes' })).toBe(false);
    expect(inviteEmailEnabled({ INVITE_EMAIL_ENABLED: ' TRUE ' })).toBe(true);
    expect(inviteEmailEnabled({ INVITE_EMAIL_ENABLED: '1' })).toBe(true);
  });

  it('off (the default): an address with no account gets nothing and the 202 says notice none, as before 0040', async () => {
    const { trip } = await world();
    const res = await invite(trip.id, 'friend@example.com', { env: OFF });
    await settle();
    expect(res.status).toBe(202);
    expect(res.body['data']).toEqual({ notice: 'none' });
    expect(mail.sent).toEqual([]);
    expect(await rows('SELECT notified_at FROM pending_email_invitations')).toEqual([{ notified_at: null }]);
  });

  it('off: a re-invite of a live pending account invitation mails nothing (only a created or renewed row did)', async () => {
    const { trip } = await world();
    await user('guest');
    await invite(trip.id, 'guest@example.com', { env: OFF });
    await invite(trip.id, 'guest@example.com', { env: OFF });
    await rows(`UPDATE trip_collaborators SET invite_notified_at = now() - interval '25 hours'`);
    await invite(trip.id, 'guest@example.com', { env: OFF });
    await settle();
    expect(mail.sent.map((m) => m.to)).toEqual(['guest@example.com']);
  });
});

describe('the invitation e-mail to an address with no account (switch on)', () => {
  it('is sent once, to that address, naming the inviter, the trip and the role, with one link to the app and no token', async () => {
    const { trip } = await world();
    const res = await invite(trip.id, '  Friend@Example.com ', { role: 'viewer' });
    await settle();
    expect(res.status).toBe(202);
    expect(res.body['data']).toEqual({ notice: 'email' });
    expect(mail.sent).toHaveLength(1);
    const m = mail.sent[0]!;
    expect(m.to).toBe('friend@example.com');
    expect(m.subject).toBe('Te invitaron a un viaje en TPlan');
    expect(m.subject).not.toMatch(/owner|Lisboa/);
    expect(m.text).toContain('owner te invitó al viaje “Lisboa 2027”');
    expect(m.text).toContain('rol de lectura');
    expect(m.text).toContain('14 días');
    const links = [...m.html.matchAll(/href="([^"]+)"/g)].map((x) => x[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(l).toMatch(/^https?:\/\/[^?#]+\/dashboard\.html$/);
    // The address is never put in the link (server logs, browser history), and nothing in the mail grants anything.
    expect(m.html).not.toMatch(/friend%40|friend@example\.com"|token|code=|\/accept/i);
    expect(await rows('SELECT notified_at FROM pending_email_invitations')).toMatchObject([{ notified_at: expect.any(Date) }]);
  });

  it('is in the language of the inviter\'s request, Spanish by default', async () => {
    const { trip } = await world();
    await invite(trip.id, 'ana@example.com', { headers: { 'accept-language': 'en-GB,en;q=0.9' } });
    await invite(trip.id, 'beto@example.com');
    await settle();
    expect(mail.sent[0]!.subject).toBe('You were invited to a trip on TPlan');
    expect(mail.sent[0]!.text).toContain('editor role');
    expect(mail.sent[1]!.subject).toBe('Te invitaron a un viaje en TPlan');
  });

  it('re-inviting the same pending address mails it again at most once per 24 hours', async () => {
    const { trip } = await world();
    await invite(trip.id, 'friend@example.com');
    await settle();
    await invite(trip.id, 'friend@example.com');
    await invite(trip.id, 'FRIEND@example.com');
    await settle();
    expect(mail.sent).toHaveLength(1);
    await rows(`UPDATE pending_email_invitations SET notified_at = now() - interval '25 hours'`);
    await invite(trip.id, 'friend@example.com');
    await settle();
    expect(mail.sent.map((m) => m.to)).toEqual(['friend@example.com', 'friend@example.com']);
  });

  it('re-inviting a pending account invitation also mails again at most once per 24 hours', async () => {
    const { trip } = await world();
    await user('guest');
    await invite(trip.id, 'guest@example.com');
    await invite(trip.id, 'guest@example.com');
    await settle();
    expect(mail.sent).toHaveLength(1);
    await rows(`UPDATE trip_collaborators SET invite_notified_at = now() - interval '25 hours'`);
    await invite(trip.id, 'guest@example.com');
    await settle();
    expect(mail.sent.map((m) => m.to)).toEqual(['guest@example.com', 'guest@example.com']);
  });

  it('sends nothing for an address whose invitation was already accepted', async () => {
    const { trip } = await world();
    const guest = await user('guest');
    await rows(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status, accepted_at) VALUES ($1, $2, 'editor', (SELECT user_id FROM trips WHERE id = $1), 'accepted', now())`,
      [trip.id, guest.id],
    );
    const res = await invite(trip.id, 'guest@example.com');
    await settle();
    expect(res.status).toBe(202);
    expect(mail.sent).toEqual([]);
    expect(await rows('SELECT count(*)::int AS n FROM pending_email_invitations')).toEqual([{ n: 0 }]);
  });

  it('a failing transport never fails the invitation: same 202, the invitation is kept, the log names no address', async () => {
    const { trip } = await world();
    mail.fail = true;
    const res = await invite(trip.id, 'friend@example.com');
    await settle();
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ success: true, message: expect.any(String), data: { notice: 'email' } });
    expect(await rows('SELECT email FROM pending_email_invitations')).toEqual([{ email: 'friend@example.com' }]);
    const failed = logs.filter((l) => l.includes('collab.notice_failed'));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('invited_address');
    for (const l of logs) expect(l).not.toContain('friend@example.com');
    // Never retried: the transport was called once and the stamp holds, so a broken server cannot multiply mails.
    mail.fail = false;
    await invite(trip.id, 'friend@example.com');
    await settle();
    expect(mail.sent).toEqual([]);
  });
});

describe('no account enumeration (switch on)', () => {
  it('the owner gets the same answer whatever the address is: account, no account, unverified, member, duplicate', async () => {
    const { trip } = await world();
    await user('guest');
    await user('unverified', false);
    const member = await user('member');
    await rows(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, invited_by, status, accepted_at) VALUES ($1, $2, 'viewer', (SELECT user_id FROM trips WHERE id = $1), 'accepted', now())`,
      [trip.id, member.id],
    );
    const answers = [
      await invite(trip.id, 'guest@example.com'),
      await invite(trip.id, 'nobody@example.com'),
      await invite(trip.id, 'unverified@example.com'),
      await invite(trip.id, 'member@example.com'),
      await invite(trip.id, 'guest@example.com'),
    ];
    await settle();
    for (const a of answers) {
      expect(a.status).toBe(202);
      expect(a.body).toEqual(answers[0]!.body);
      expect([...a.headers.keys()].sort()).toEqual([...answers[0]!.headers.keys()].sort());
    }
    // An unverified account and no account get the same mail (it speaks of signing in or creating an account).
    const byTo = new Map(mail.sent.map((m) => [m.to, m]));
    expect([...byTo.keys()].sort()).toEqual(['guest@example.com', 'nobody@example.com', 'unverified@example.com']);
    expect(byTo.get('nobody@example.com')!.text).toEqual(byTo.get('unverified@example.com')!.text);
    expect(byTo.get('nobody@example.com')!.subject).toBe(byTo.get('unverified@example.com')!.subject);
  });
});

describe('anti-abuse caps and limits (switch on)', () => {
  it(`one owner causes at most ${EMAIL_CAPS.perOwner} invitation e-mails in 24 hours, both kinds counted together`, async () => {
    const { owner } = await world();
    await user('guest');
    const trips = await Promise.all(Array.from({ length: 3 }, (_, i) => insertTrip(owner.id, { name: `T${i}` })));
    await invite(trips[0]!.id, 'guest@example.com');
    for (let i = 0; i < EMAIL_CAPS.perOwner + 2; i++) await invite(trips[1 + (i % 2)]!.id, `p${i}@example.com`);
    await settle();
    expect(mail.sent).toHaveLength(EMAIL_CAPS.perOwner);
    expect(mail.sent[0]!.to).toBe('guest@example.com');
    // Over the cap the invitations still exist.
    expect(await rows('SELECT count(*)::int AS n FROM pending_email_invitations')).toEqual([{ n: EMAIL_CAPS.perOwner + 2 }]);
  });

  it(`one address with no account gets at most ${EMAIL_CAPS.perRecipient} invitation e-mails in 24 hours, from anybody`, async () => {
    const owners = await Promise.all(Array.from({ length: EMAIL_CAPS.perRecipient + 1 }, (_, i) => user(`o${i}`)));
    for (const [i, o] of owners.entries()) {
      const t = await insertTrip(o.id, { name: `Trip ${i}` });
      await invite(t.id, 'target@example.com', { sub: `o${i}` });
    }
    await settle();
    expect(mail.sent).toHaveLength(EMAIL_CAPS.perRecipient);
  });

  it('per trip: 20 invitation attempts a day, counted only after the owner check, so a stranger cannot spend them', async () => {
    const { trip } = await world();
    await user('stranger');
    await user('editor');
    __setRateLimitingEnabledForTests(true);
    __resetRateLimitsForTests();
    for (let i = 0; i < 5; i++) expect((await invite(trip.id, `x${i}@example.com`, { sub: 'stranger' })).status).toBe(404);
    for (let i = 0; i < 20; i++) expect((await invite(trip.id, `a${i % 5}@example.com`)).status).toBe(202);
    const over = await invite(trip.id, 'late@example.com');
    expect(over.status).toBe(429);
    expect(over.headers.get('retry-after')).toMatch(/^\d+$/);
    // Another trip of the same owner has its own bucket (the per-user one, 30 a day, still counts both).
    const other = await insertTrip((await rows(`SELECT id FROM users WHERE keycloak_id = 'owner'`))[0].id, { name: 'Otro' });
    expect((await invite(other.id, 'b@example.com')).status).toBe(202);
    // Off, there is no per-trip bucket (a deploy changes nothing): only the per-user one, 30 a day.
    __resetRateLimitsForTests();
    for (let i = 0; i < 25; i++) expect((await invite(trip.id, `a${i % 5}@example.com`, { env: OFF })).status).toBe(202);
  });
});
