import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

// Real routes + real Postgres; only JWT verification is faked (ARCH-03).
vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import { closeDbPools } from '../db';
import { decodeCursor, encodeCursor, MAX_PAGE_LIMIT } from '../http/pagination';
import { call, type CallResult } from '../test-utils/app';
import { closeTestPool, insertTrip, insertUser, resetDb, testEnv, testPool } from '../test-utils/db';

// BE-08 point 8 (docs/api/status-codes-transition.md): optional `limit` and `cursor` on GET /trips, GET /trips/shared and
// GET /trips/:id/expenses, behind API_STATUS_V2. Without the parameters, or without the flag, the whole list as before.

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

const on = () => testEnv({ API_STATUS_V2: 'true' });
const ids = (res: CallResult) => (res.body['data'] as Array<{ id: number }>).map((r) => r.id);

/** Five trips a minute apart, created out of id order, so the list order is not the id order. */
async function fiveTrips() {
  const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner', email_verified_at: new Date() });
  const base = Date.parse('2026-01-10T10:00:00Z');
  const trips = [];
  for (const minute of [3, 0, 4, 1, 2]) trips.push(await insertTrip(owner.id, { created_at: new Date(base + minute * 60_000) }));
  return { owner, trips };
}

/** Every page from the first, following next_cursor. */
async function walk(url: string, limit: number): Promise<{ pages: CallResult[]; ids: number[] }> {
  const pages: CallResult[] = [];
  let cursor: string | null = null;
  do {
    const sep = url.includes('?') ? '&' : '?';
    const res = await call('GET', `${url}${sep}limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`, { sub: 'owner', env: on() });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    pages.push(res);
    cursor = res.body['next_cursor'] as string | null;
    expect(pages.length).toBeLessThan(20);
  } while (cursor !== null);
  return { pages, ids: pages.flatMap(ids) };
}

describe('GET /api/trips pages (BE-08 point 8)', () => {
  it('flag off: limit and cursor are ignored, the whole list as before', async () => {
    await fiveTrips();
    const all = await call('GET', '/api/trips', { sub: 'owner' });
    const asked = await call('GET', '/api/trips?limit=2&cursor=garbage', { sub: 'owner' });
    expect(asked.status).toBe(200);
    expect(asked.body).toEqual(all.body);
    expect(asked.headers.get('link')).toBeNull();
    expect(asked.body).not.toHaveProperty('next_cursor');
  });

  it('flag on without parameters: the same whole list, no next_cursor', async () => {
    await fiveTrips();
    const off = await call('GET', '/api/trips', { sub: 'owner' });
    const plain = await call('GET', '/api/trips', { sub: 'owner', env: on() });
    expect(plain.body).toEqual(off.body);
    expect(plain.headers.get('link')).toBeNull();
  });

  it('flag on: pages of 2 walk the list in its order, newest first, with Link rel="next" until the last page', async () => {
    await fiveTrips();
    const whole = ids(await call('GET', '/api/trips', { sub: 'owner' }));
    const { pages, ids: walked } = await walk('/api/trips', 2);
    expect(walked).toEqual(whole);
    expect(pages.map((p) => ids(p).length)).toEqual([2, 2, 1]);
    const next = pages[0]!.body['next_cursor'] as string;
    expect(pages[0]!.headers.get('link')).toBe(`</api/trips?limit=2&cursor=${next}>; rel="next"`);
    expect(pages[2]!.body['next_cursor']).toBeNull();
    expect(pages[2]!.headers.get('link')).toBeNull();
    // A page carries the rows exactly as the whole list does.
    const rows = (await call('GET', '/api/trips', { sub: 'owner' })).body['data'] as unknown[];
    expect(pages[0]!.body['data']).toEqual(rows.slice(0, 2));
  });

  it('a row removed between two pages neither repeats nor skips another one', async () => {
    const { owner } = await fiveTrips();
    const first = await call('GET', '/api/trips?limit=2', { sub: 'owner', env: on() });
    const [, last] = ids(first);
    await testPool().query('DELETE FROM trips WHERE id = $1 AND user_id = $2', [last, owner.id]);
    const second = await call('GET', `/api/trips?limit=2&cursor=${first.body['next_cursor'] as string}`, { sub: 'owner', env: on() });
    const whole = ids(await call('GET', '/api/trips', { sub: 'owner' }));
    expect(ids(second)).toEqual(whole.slice(1, 3));
  });

  it.each([['0'], [String(MAX_PAGE_LIMIT + 1)], ['abc'], ['1.5'], ['-1']])('limit=%s → 422 validation_error on limit', async (limit) => {
    await fiveTrips();
    const res = await call('GET', `/api/trips?limit=${limit}`, { sub: 'owner', env: on() });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'validation_error', issues: [{ path: 'limit', code: 'invalid_limit' }] });
  });

  it.each([['garbage!'], [encodeCursor({ at: 1, id: 0 })], [Buffer.from('{"a":1}').toString('base64url')]])('cursor=%s → 422 on cursor', async (cursor) => {
    await fiveTrips();
    const res = await call('GET', `/api/trips?cursor=${encodeURIComponent(cursor)}`, { sub: 'owner', env: on() });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ code: 'validation_error', issues: [{ path: 'cursor', code: 'invalid_cursor' }] });
  });

  it('a cursor alone pages with the default size, from any position (the row it names may be gone)', async () => {
    await fiveTrips();
    const whole = ids(await call('GET', '/api/trips', { sub: 'owner' }));
    // Between the trips of minutes 4 and 3: the four older ones come next.
    const res = await call('GET', `/api/trips?cursor=${encodeCursor({ at: Date.parse('2026-01-10T10:03:30Z'), id: 1 })}`, { sub: 'owner', env: on() });
    expect(res.status).toBe(200);
    expect(ids(res)).toEqual(whole.slice(1));
    expect(res.body['next_cursor']).toBeNull();
  });
});

describe('GET /api/trips/shared and /api/trips/:id/expenses pages (BE-08 point 8)', () => {
  it('shared trips page like the owned ones', async () => {
    const { trips } = await fiveTrips();
    const guest = await insertUser({ keycloak_id: 'guest', email: 'guest@example.com', name: 'guest', email_verified_at: new Date() });
    for (const t of trips) {
      await testPool().query(
        `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by, accepted_at) VALUES ($1, $2, 'viewer', 'accepted', $3, now())`,
        [t.id, guest.id, t.user_id],
      );
    }
    const whole = ids(await call('GET', '/api/trips/shared', { sub: 'guest' }));
    expect(whole).toHaveLength(5);
    const pages: number[] = [];
    let cursor: string | null = null;
    do {
      const res: CallResult = await call('GET', `/api/trips/shared?limit=3${cursor ? `&cursor=${cursor}` : ''}`, { sub: 'guest', env: on() });
      pages.push(...ids(res));
      cursor = res.body['next_cursor'] as string | null;
    } while (cursor !== null);
    expect(pages).toEqual(whole);
  });

  it('expenses page oldest first, like the whole list; flag off ignores the parameters', async () => {
    const { trips } = await fiveTrips();
    const trip = trips[0]!.id;
    for (const [i, day] of ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04'].entries()) {
      const res = await call('POST', `/api/trips/${trip}/expenses`, {
        sub: 'owner',
        body: { kind: 'actual', category: 'food', description: `Meal ${i}`, amount_minor: 1000 + i, currency: 'JPY', paid_on: day },
      });
      expect(res.status).toBe(201);
    }
    const whole = ids(await call('GET', `/api/trips/${trip}/expenses`, { sub: 'owner' }));
    expect((await walk(`/api/trips/${trip}/expenses`, 3)).ids).toEqual(whole);
    expect(ids(await call('GET', `/api/trips/${trip}/expenses?limit=1`, { sub: 'owner' }))).toEqual(whole);
  });
});

describe('the cursor (BE-08 point 8)', () => {
  it('round-trips and refuses anything else', () => {
    const key = { at: Date.parse('2026-01-10T10:00:00.123Z'), id: 42 };
    expect(decodeCursor(encodeCursor(key))).toEqual(key);
    for (const bad of ['', '!!', 'a'.repeat(201), Buffer.from('[1]').toString('base64url'), Buffer.from('[1.5,2]').toString('base64url'), Buffer.from('[1,"2"]').toString('base64url')]) {
      expect(decodeCursor(bad), bad).toBeNull();
    }
  });
});
