import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));
vi.mock('../auth/otp-email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/otp-email')>()),
  deliverEmail: async () => {},
}));

import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertActivity, insertDay, insertDestination, insertTrip, insertUser, resetDb, testPool } from '../test-utils/db';
import { nameForOthers } from '../auth/display-name';
import { userClaimsFromJwt } from '../middleware/user';

// SV-05 (docs/audits/2026-12-12-auditoria-completa, annex 12): members of a trip see display names, never another
// person's e-mail address. Older accounts stored the address as their name (sign-up by e-mail made it the username),
// so every response a member or an invitee receives is checked for an "@" anywhere in its body.

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

async function user(sub: string) {
  // The name is the address on purpose: the case of an account created before this fix.
  return insertUser({ keycloak_id: sub, email: `${sub}@example.com`, name: `${sub}@example.com`, email_verified_at: new Date() });
}

const noAt = (label: string, body: unknown) => expect(JSON.stringify(body), `${label} holds an "@"`).not.toContain('@');

describe('SV-05: no e-mail address in what a member or an invitee receives', () => {
  it('invitation, shared trip list, trip, members: no "@" anywhere', async () => {
    const owner = await user('owner');
    await user('member');
    await user('other');
    const trip = await insertTrip(owner.id, { name: 'Kyoto' });
    const dest = await insertDestination(trip.id);
    const day = await insertDay(dest.id);
    await insertActivity(day.id);

    for (const sub of ['member', 'other']) {
      const inv = await call('POST', `/api/trips/${trip.id}/collaborators`, { sub: 'owner', body: { email: `${sub}@example.com`, role: 'viewer' } });
      expect(inv.status).toBeLessThan(300);
      await testPool().query(`UPDATE users SET name = email`);
      const list = await call('GET', '/api/trips/invitations', { sub });
      expect(list.status).toBe(200);
      noAt('GET /api/trips/invitations', list.body);
      const id = (list.body['data'] as { id: number }[])[0]!.id;
      expect((await call('POST', `/api/trips/invitations/${id}/accept`, { sub })).status).toBe(200);
    }

    // Each request above refreshed its caller's name from the test token; put the old-style names back.
    await testPool().query(`UPDATE users SET name = email`);

    const shared = await call('GET', '/api/trips/shared', { sub: 'member' });
    expect(shared.status).toBe(200);
    noAt('GET /api/trips/shared', shared.body);
    expect(JSON.stringify(shared.body)).toContain('o***'); // the shared trip is listed, with the masked owner

    const one = await call('GET', `/api/trips/${trip.id}`, { sub: 'member' });
    expect(one.status).toBe(200);
    noAt(`GET /api/trips/${trip.id}`, one.body);
    expect((one.body['data'] as { owner_name?: string }).owner_name).toBe('o***');

    const members = await call('GET', `/api/trips/${trip.id}/collaborators`, { sub: 'member' });
    expect(members.status).toBe(200);
    noAt(`GET /api/trips/${trip.id}/collaborators`, members.body);
  });

  it('the owner still sees the addresses they invited (they typed them)', async () => {
    const owner = await user('owner');
    await user('member');
    const trip = await insertTrip(owner.id);
    await call('POST', `/api/trips/${trip.id}/collaborators`, { sub: 'owner', body: { email: 'member@example.com', role: 'viewer' } });
    const res = await call('GET', `/api/trips/${trip.id}/collaborators`, { sub: 'owner' });
    expect(JSON.stringify(res.body)).toContain('member@example.com');
  });
});

describe('nameForOthers', () => {
  it.each([
    ['ana@example.com', 'a***'],
    ['  Ana López ', 'Ana López'],
    ['', ''],
    ['@weird', '***'],
    ['ñandú@x.com', 'ñ***'],
  ])('%j -> %j', (input, out) => expect(nameForOthers(input)).toBe(out));
});

describe('the stored name is never derived from an e-mail username', () => {
  it('preferred_username that is an address gives an empty name; a plain one is kept; the subject is never used', () => {
    const base = { sub: 'kc-1', email: 'a@b.com', email_verified: true } as const;
    expect(userClaimsFromJwt({ ...base, preferred_username: 'a@b.com' } as never).name).toBe('');
    expect(userClaimsFromJwt({ ...base, preferred_username: 'ana' } as never).name).toBe('ana');
    expect(userClaimsFromJwt({ ...base } as never).name).toBe('');
    expect(userClaimsFromJwt({ ...base, name: 'Ana López', preferred_username: 'a@b.com' } as never).name).toBe('Ana López');
  });
});
