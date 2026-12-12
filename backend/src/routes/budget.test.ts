import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';

// Real routes + real Postgres; only JWT verification is faked (ARCH-03).
vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import app from '../index';
import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, insertTrip, insertTripTree, insertUser, resetDb, testEnv, testPool } from '../test-utils/db';
import { CURRENCY_CODES, MAX_EXPENSES_PER_TRIP } from '../validation/budget';

beforeEach(resetDb);
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

async function world() {
  const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner' });
  const intruder = await insertUser({ keycloak_id: 'intruder', email: 'intruder@example.com', name: 'intruder' });
  const trip = await insertTrip(owner.id);
  const foreign = await insertTrip(intruder.id);
  return { owner, intruder, trip: trip.id, foreign: foreign.id };
}

const EXPENSE = {
  kind: 'actual',
  category: 'food',
  description: 'Ramen',
  amount_minor: 1500,
  currency: 'JPY',
  paid_on: '2026-03-02',
};

const B = (trip: number) => `/api/trips/${trip}/budget`;
const E = (trip: number) => `/api/trips/${trip}/expenses`;

async function rows(table: string, where = 'true'): Promise<Record<string, unknown>[]> {
  return (await testPool().query(`SELECT * FROM ${table} WHERE ${where}`)).rows;
}

describe('currency list', () => {
  it('only holds codes the runtime knows, upper-case and unique, and the common ones', () => {
    const supported = new Set(Intl.supportedValuesOf('currency'));
    expect(CURRENCY_CODES.filter((c) => !supported.has(c))).toEqual([]);
    expect(new Set(CURRENCY_CODES).size).toBe(CURRENCY_CODES.length);
    for (const c of ['JPY', 'USD', 'EUR', 'GBP', 'ARS', 'KWD', 'CHF']) expect(CURRENCY_CODES).toContain(c);
  });
});

describe('authentication and authorization (owner only, SEC-22)', () => {
  it('401 without a token on every endpoint', async () => {
    const { trip } = await world();
    const reqs: [string, string, unknown?][] = [
      ['GET', B(trip)],
      ['PUT', B(trip), { base_currency: 'JPY' }],
      ['PUT', `${B(trip)}/rates/USD`, { rate_e8: 1, as_of: '2026-03-01' }],
      ['DELETE', `${B(trip)}/rates/USD`],
      ['GET', E(trip)],
      ['POST', E(trip), EXPENSE],
      ['PATCH', `${E(trip)}/1`, { description: 'x' }],
      ['DELETE', `${E(trip)}/1`],
    ];
    for (const [method, path, body] of reqs) {
      const r = await call(method, path, { body });
      expect(r.status, `${method} ${path}`).toBe(401);
    }
  });

  it('a foreign or missing trip answers 404 everywhere, and writes nothing', async () => {
    const { foreign } = await world();
    await call('POST', E(foreign), { sub: 'intruder', body: EXPENSE });
    await call('PUT', B(foreign), { sub: 'intruder', body: { base_currency: 'JPY' } });
    const [own] = await rows('trip_expenses', `trip_id = ${foreign}`);
    expect(own).toBeDefined();
    const before = JSON.stringify([await rows('trip_expenses'), await rows('trip_budgets'), await rows('trip_fx_rates')]);

    for (const trip of [foreign, 99999]) {
      const reqs: [string, string, unknown?][] = [
        ['GET', B(trip)],
        ['PUT', B(trip), { base_currency: 'USD' }],
        ['PUT', `${B(trip)}/rates/EUR`, { rate_e8: 5, as_of: '2026-03-01' }],
        ['DELETE', `${B(trip)}/rates/EUR`],
        ['GET', E(trip)],
        ['POST', E(trip), EXPENSE],
        ['PATCH', `${E(trip)}/${(own as { id: number }).id}`, { description: 'hijack' }],
        ['DELETE', `${E(trip)}/${(own as { id: number }).id}`],
      ];
      for (const [method, path, body] of reqs) {
        // 'owner' is signed in but does not own `foreign`; for 99999 nobody does.
        const r = await call(method, path, { sub: 'owner', body });
        expect(r.status, `${method} ${path}`).toBe(404);
      }
    }
    const after = JSON.stringify([await rows('trip_expenses'), await rows('trip_budgets'), await rows('trip_fx_rates')]);
    expect(after).toBe(before);
  });

  it('an expense id of another trip is 404 even under a trip the caller owns', async () => {
    const { trip, foreign } = await world();
    const created = await call('POST', E(foreign), { sub: 'intruder', body: EXPENSE });
    const id = (created.body['data'] as { id: number }).id;
    const patch = await call('PATCH', `${E(trip)}/${id}`, { sub: 'owner', body: { description: 'x' } });
    const del = await call('DELETE', `${E(trip)}/${id}`, { sub: 'owner' });
    expect([patch.status, del.status]).toEqual([404, 404]);
    expect(await rows('trip_expenses', `id = ${id}`)).toHaveLength(1);
  });

  it('400 for a malformed trip or expense id', async () => {
    const { trip } = await world();
    expect((await call('GET', '/api/trips/abc/budget', { sub: 'owner' })).status).toBe(400);
    expect((await call('GET', '/api/trips/1.5/expenses', { sub: 'owner' })).status).toBe(400);
    expect((await call('DELETE', `${E(trip)}/0x1`, { sub: 'owner' })).status).toBe(400);
  });
});

describe('expenses CRUD', () => {
  it('creates, lists, updates and deletes; amounts round-trip as integers', async () => {
    const { trip } = await world();
    const created = await call('POST', E(trip), { sub: 'owner', body: EXPENSE });
    expect(created.status).toBe(201);
    const data = created.body['data'] as Record<string, unknown>;
    expect(data).toMatchObject({ ...EXPENSE, trip_id: trip, amount_minor: 1500 });
    expect(typeof data['amount_minor']).toBe('number');

    const list = await call('GET', E(trip), { sub: 'owner' });
    expect((list.body['data'] as unknown[]).length).toBe(1);

    const patched = await call('PATCH', `${E(trip)}/${data['id']}`, {
      sub: 'owner',
      body: { kind: 'planned', amount_minor: 0, currency: 'usd', paid_on: null },
    });
    expect(patched.status).toBe(200);
    expect(patched.body['data']).toMatchObject({ kind: 'planned', amount_minor: 0, currency: 'USD', paid_on: null });

    expect((await call('DELETE', `${E(trip)}/${data['id']}`, { sub: 'owner' })).status).toBe(200);
    expect((await call('DELETE', `${E(trip)}/${data['id']}`, { sub: 'owner' })).status).toBe(404);
    expect(((await call('GET', E(trip), { sub: 'owner' })).body['data'] as unknown[]).length).toBe(0);
  });

  it('keeps the largest allowed amount exact', async () => {
    const { trip } = await world();
    const r = await call('POST', E(trip), { sub: 'owner', body: { ...EXPENSE, amount_minor: 1_000_000_000_000 } });
    expect(r.status).toBe(201);
    expect((r.body['data'] as { amount_minor: number }).amount_minor).toBe(1_000_000_000_000);
  });

  it('rejects invalid bodies with 422 and writes nothing', async () => {
    const { trip } = await world();
    const bad: [string, unknown][] = [
      ['float amount', { ...EXPENSE, amount_minor: 12.5 }],
      ['string amount', { ...EXPENSE, amount_minor: '1500' }],
      ['negative amount', { ...EXPENSE, amount_minor: -1 }],
      ['amount over the cap', { ...EXPENSE, amount_minor: 1_000_000_000_001 }],
      ['NaN-like amount', { ...EXPENSE, amount_minor: null }],
      ['unknown currency', { ...EXPENSE, currency: 'XXX' }],
      ['retired currency', { ...EXPENSE, currency: 'HRK' }],
      ['4-letter currency', { ...EXPENSE, currency: 'JPYY' }],
      ['numeric currency', { ...EXPENSE, currency: '392' }],
      ['missing currency', { ...EXPENSE, currency: undefined }],
      ['bad category', { ...EXPENSE, category: 'shopping' }],
      ['bad kind', { ...EXPENSE, kind: 'estimated' }],
      ['empty description', { ...EXPENSE, description: '   ' }],
      ['NUL in description', { ...EXPENSE, description: 'a\u0000b' }],
      ['256-char description', { ...EXPENSE, description: 'x'.repeat(256) }],
      ['bad date', { ...EXPENSE, paid_on: '2026-02-30' }],
      ['year 0000', { ...EXPENSE, paid_on: '0000-01-01' }],
    ];
    for (const [name, body] of bad) {
      const r = await call('POST', E(trip), { sub: 'owner', body });
      expect(r.status, name).toBe(422);
      expect(r.body['code'], name).toBe('validation_error');
    }
    expect(await rows('trip_expenses')).toHaveLength(0);
  });

  it('rejects an empty PATCH and an invalid field', async () => {
    const { trip } = await world();
    const id = ((await call('POST', E(trip), { sub: 'owner', body: EXPENSE })).body['data'] as { id: number }).id;
    expect((await call('PATCH', `${E(trip)}/${id}`, { sub: 'owner', body: {} })).status).toBe(422);
    expect((await call('PATCH', `${E(trip)}/${id}`, { sub: 'owner', body: { currency: 'ZZZ' } })).status).toBe(422);
    expect((await rows('trip_expenses', `id = ${id}`))[0]).toMatchObject({ description: 'Ramen', currency: 'JPY' });
  });

  it('caps the expenses of one trip', async () => {
    const { trip } = await world();
    await testPool().query(
      `INSERT INTO trip_expenses (trip_id, kind, category, description, amount_minor, currency)
       SELECT $1, 'planned', 'other', 'n' || g, 1, 'JPY' FROM generate_series(1, $2) g`,
      [trip, MAX_EXPENSES_PER_TRIP],
    );
    const r = await call('POST', E(trip), { sub: 'owner', body: EXPENSE });
    expect(r.status).toBe(422);
  });
});

describe('main currency and manual rates', () => {
  it('starts empty, then stores the currency (upper-cased)', async () => {
    const { trip } = await world();
    expect((await call('GET', B(trip), { sub: 'owner' })).body['data']).toEqual({ base_currency: null, rates: [], version: null });
    const put = await call('PUT', B(trip), { sub: 'owner', body: { base_currency: 'eur' } });
    expect(put.status).toBe(200);
    expect(put.body['data']).toEqual({ base_currency: 'EUR', rates: [], version: 1 });
  });

  it('rejects a bad main currency', async () => {
    const { trip } = await world();
    for (const base_currency of ['XXX', 'EU', '', 12, null]) {
      expect((await call('PUT', B(trip), { sub: 'owner', body: { base_currency } })).status).toBe(422);
    }
  });

  it('stores, replaces and deletes a rate as an integer scaled by 1e8', async () => {
    const { trip } = await world();
    await call('PUT', B(trip), { sub: 'owner', body: { base_currency: 'USD' } });
    const first = await call('PUT', `${B(trip)}/rates/jpy`, { sub: 'owner', body: { rate_e8: 660000, as_of: '2026-03-01' } });
    expect(first.status).toBe(200);
    expect(first.body['data']).toEqual({ currency: 'JPY', rate_e8: 660000, as_of: '2026-03-01' });
    await call('PUT', `${B(trip)}/rates/JPY`, { sub: 'owner', body: { rate_e8: 670000, as_of: '2026-03-05' } });
    const budget = (await call('GET', B(trip), { sub: 'owner' })).body['data'];
    expect(budget).toEqual({ base_currency: 'USD', rates: [{ currency: 'JPY', rate_e8: 670000, as_of: '2026-03-05' }], version: 3 });
    expect((await call('DELETE', `${B(trip)}/rates/JPY`, { sub: 'owner' })).status).toBe(200);
    expect((await call('DELETE', `${B(trip)}/rates/JPY`, { sub: 'owner' })).status).toBe(404);
  });

  it('validates rates: positive integer, known currency, not the main currency, main currency set first', async () => {
    const { trip } = await world();
    const rate = (cur: string, body: unknown) => call('PUT', `${B(trip)}/rates/${cur}`, { sub: 'owner', body });
    expect((await rate('JPY', { rate_e8: 660000, as_of: '2026-03-01' })).status).toBe(422); // no main currency yet
    await call('PUT', B(trip), { sub: 'owner', body: { base_currency: 'USD' } });
    expect((await rate('USD', { rate_e8: 100000000, as_of: '2026-03-01' })).status).toBe(422);
    expect((await rate('XXX', { rate_e8: 5, as_of: '2026-03-01' })).status).toBe(422);
    expect((await rate('JPY', { rate_e8: 0, as_of: '2026-03-01' })).status).toBe(422);
    expect((await rate('JPY', { rate_e8: -5, as_of: '2026-03-01' })).status).toBe(422);
    expect((await rate('JPY', { rate_e8: 0.5, as_of: '2026-03-01' })).status).toBe(422);
    expect((await rate('JPY', { rate_e8: 1e15 + 1, as_of: '2026-03-01' })).status).toBe(422);
    expect((await rate('JPY', { rate_e8: 5, as_of: 'tomorrow' })).status).toBe(422);
    expect(await rows('trip_fx_rates')).toHaveLength(0);
  });

  it('changing the main currency clears the rates; choosing the same one keeps them', async () => {
    const { trip } = await world();
    await call('PUT', B(trip), { sub: 'owner', body: { base_currency: 'USD' } });
    await call('PUT', `${B(trip)}/rates/JPY`, { sub: 'owner', body: { rate_e8: 660000, as_of: '2026-03-01' } });
    await call('PUT', B(trip), { sub: 'owner', body: { base_currency: 'USD' } });
    expect(await rows('trip_fx_rates')).toHaveLength(1);
    const changed = await call('PUT', B(trip), { sub: 'owner', body: { base_currency: 'EUR' } });
    expect(changed.body['data']).toEqual({ base_currency: 'EUR', rates: [], version: 4 });
  });
});

describe('link to a transit leg (BUDGET-01)', () => {
  async function leg(trip: number) {
    const a = (await testPool().query(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Tokyo', 'Japan') RETURNING id`, [trip])).rows[0].id;
    const b = (await testPool().query(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Kyoto', 'Japan') RETURNING id`, [trip])).rows[0].id;
    const { rows } = await testPool().query(
      `INSERT INTO transits (trip_id, from_destination_id, to_destination_id, mode) VALUES ($1, $2, $3, 'train') RETURNING id`,
      [trip, a, b],
    );
    return rows[0].id as number;
  }

  it('creates an expense for a leg, reads the link back, changes it and clears it', async () => {
    const { trip } = await world();
    const legId = await leg(trip);
    const created = await call('POST', E(trip), { sub: 'owner', body: { ...EXPENSE, transit_id: legId } });
    expect(created.status).toBe(201);
    const id = (created.body['data'] as { id: number }).id;
    expect(created.body['data']).toMatchObject({ transit_id: legId });
    const second = await leg(trip);
    const moved = await call('PATCH', `${E(trip)}/${id}`, { sub: 'owner', body: { transit_id: second } });
    expect(moved.body['data']).toMatchObject({ transit_id: second });
    const cleared = await call('PATCH', `${E(trip)}/${id}`, { sub: 'owner', body: { transit_id: null } });
    expect(cleared.body['data']).toMatchObject({ transit_id: null });
    expect(((await call('GET', E(trip), { sub: 'owner' })).body['data'] as { transit_id: number | null }[])[0]!.transit_id).toBeNull();
  });

  it('the link is optional: an expense without it has transit_id null', async () => {
    const { trip } = await world();
    const r = await call('POST', E(trip), { sub: 'owner', body: EXPENSE });
    expect(r.body['data']).toMatchObject({ transit_id: null });
  });

  it('rejects a leg of another trip, a missing leg and a malformed id with 422, writing nothing', async () => {
    const { owner, trip, foreign } = await world();
    const mine = await leg(trip);
    const otherOwn = (await insertTrip(owner.id)).id;
    const sameOwnerLeg = await leg(otherOwn);
    const foreignLeg = await leg(foreign);
    await call('POST', E(trip), { sub: 'owner', body: { ...EXPENSE, transit_id: mine } });
    for (const bad of [sameOwnerLeg, foreignLeg, 999999]) {
      const post = await call('POST', E(trip), { sub: 'owner', body: { ...EXPENSE, transit_id: bad } });
      expect(post.status, String(bad)).toBe(422);
      expect(JSON.stringify(post.body['issues'])).toContain('transit_id');
      const id = ((await rows('trip_expenses', `trip_id = ${trip}`))[0] as { id: number }).id;
      const patch = await call('PATCH', `${E(trip)}/${id}`, { sub: 'owner', body: { transit_id: bad } });
      expect(patch.status, String(bad)).toBe(422);
    }
    for (const bad of [0, -1, 1.5, '3']) {
      expect((await call('POST', E(trip), { sub: 'owner', body: { ...EXPENSE, transit_id: bad } })).status).toBe(422);
    }
    expect(await rows('trip_expenses', `trip_id = ${trip}`)).toHaveLength(1);
    expect(((await rows('trip_expenses', `trip_id = ${trip}`))[0] as { transit_id: number }).transit_id).toBe(mine);
  });

  it('deleting the leg keeps the expense and clears the link', async () => {
    const { trip } = await world();
    const legId = await leg(trip);
    await call('POST', E(trip), { sub: 'owner', body: { ...EXPENSE, transit_id: legId } });
    expect((await call('DELETE', `/api/trips/${trip}/transits/${legId}`, { sub: 'owner' })).status).toBe(200);
    const list = (await call('GET', E(trip), { sub: 'owner' })).body['data'] as { description: string; transit_id: number | null }[];
    expect(list).toMatchObject([{ description: 'Ramen', transit_id: null }]);
  });

  it('deleting the trip removes the legs and the expenses together', async () => {
    const { trip } = await world();
    await call('POST', E(trip), { sub: 'owner', body: { ...EXPENSE, transit_id: await leg(trip) } });
    expect((await call('DELETE', `/api/trips/${trip}`, { sub: 'owner' })).status).toBe(200);
    expect(await rows('trip_expenses', `trip_id = ${trip}`)).toHaveLength(0);
    expect(await rows('transits', `trip_id = ${trip}`)).toHaveLength(0);
  });
});

describe('privacy', () => {
  it('the public share payload never carries any budget data', async () => {
    const { user, trip } = await insertTripTree({ keycloak_id: 'owner', email: 'o@example.com' });
    await testPool().query('UPDATE trips SET is_public = true WHERE id = $1', [trip.id]);
    await call('PUT', B(trip.id), { sub: user.keycloak_id, body: { base_currency: 'JPY' } });
    await call('PUT', `${B(trip.id)}/rates/USD`, { sub: user.keycloak_id, body: { rate_e8: 15000000000, as_of: '2026-03-01' } });
    await call('POST', E(trip.id), { sub: user.keycloak_id, body: { ...EXPENSE, description: 'SECRET-SPEND' } });

    const [{ public_slug }] = (await testPool().query('SELECT public_slug FROM trips WHERE id = $1', [trip.id])).rows;
    const res = await app.request(`/api/public/trips/${public_slug}`, {}, testEnv());
    expect(res.status).toBe(200);
    const text = await res.text();
    for (const needle of ['SECRET-SPEND', 'expense', 'amount_minor', 'base_currency', 'rate_e8', 'fx_rate', 'budget']) {
      expect(text, needle).not.toContain(needle);
    }
  });

  it('the trip detail and list responses do not carry it either', async () => {
    const { user, trip } = await insertTripTree({ keycloak_id: 'owner', email: 'o@example.com' });
    await call('PUT', B(trip.id), { sub: user.keycloak_id, body: { base_currency: 'JPY' } });
    await call('POST', E(trip.id), { sub: user.keycloak_id, body: EXPENSE });
    for (const path of [`/api/trips/${trip.id}`, '/api/trips']) {
      const res = await app.request(path, { headers: { 'x-test-sub': user.keycloak_id } }, testEnv());
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(text).not.toMatch(/amount_minor|base_currency|rate_e8/);
    }
  });
});

describe('cascade delete', () => {
  it('deleting the trip removes its budget, expenses and rates; another trip is untouched', async () => {
    const { owner, trip } = await world();
    const other = (await insertTrip(owner.id)).id;
    for (const t of [trip, other]) {
      await call('PUT', B(t), { sub: 'owner', body: { base_currency: 'USD' } });
      await call('PUT', `${B(t)}/rates/JPY`, { sub: 'owner', body: { rate_e8: 660000, as_of: '2026-03-01' } });
      await call('POST', E(t), { sub: 'owner', body: EXPENSE });
    }
    expect((await call('DELETE', `/api/trips/${trip}`, { sub: 'owner' })).status).toBe(200);
    for (const table of ['trip_budgets', 'trip_expenses', 'trip_fx_rates']) {
      expect(await rows(table, `trip_id = ${trip}`), table).toHaveLength(0);
      expect(await rows(table, `trip_id = ${other}`), table).toHaveLength(1);
    }
  });

  it('deleting the user removes everything through the trip', async () => {
    const { owner, trip } = await world();
    await call('POST', E(trip), { sub: 'owner', body: EXPENSE });
    await testPool().query('DELETE FROM users WHERE id = $1', [owner.id]);
    expect(await rows('trip_expenses')).toHaveLength(0);
  });
});
