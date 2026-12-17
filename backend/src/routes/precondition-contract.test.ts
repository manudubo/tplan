import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import app from '../index';
import { closeDbPools } from '../db';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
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
  testEnv,
  testPool,
} from '../test-utils/db';

// Audit 2026-12-12, QA-01: the If-Match rules as contracts/api-preconditions.json writes them down, run against the REAL
// handlers. tests/e2e/fake-preconditions.spec.ts runs the same cases against the e2e fakes (mockTripStore, mockBudget), so a
// change here that the fakes do not follow, or a fake that drifts, fails one side.

type Row = 'trip' | 'destination' | 'day' | 'dayOrder' | 'activity' | 'hotel' | 'transit' | 'budget' | 'expense' | 'bank';
interface Write { id: string; method: string; path: string; body?: unknown; row: Row; policy: 'required' | 'optional' | 'honoured'; etag?: boolean; deletes?: boolean }
interface Scenario { id: string; as: 'owner' | 'ownerWithEditor' | 'editor'; ifMatch: null | 'current' | 'weak' | 'stale' | 'malformed'; status: number; statusV2?: number; code?: string; written: boolean; version?: 'bumped' | 'same' }

const contract = JSON.parse(readFileSync(resolve(__dirname, '../../../contracts/api-preconditions.json'), 'utf8')) as {
  writes: Write[];
  policies: Record<Write['policy'], Scenario[]>;
};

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

interface Answer { status: number; headers: Headers; body: Record<string, unknown> }

/** BE-08: every case runs against the backend with API_STATUS_V2 off (the default) and on. */
let statusV2 = false;

async function send(method: string, path: string, sub: string, headers: Record<string, string> = {}, body?: unknown): Promise<Answer> {
  const h: Record<string, string> = { 'x-test-sub': sub, ...headers };
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const env = testEnv(statusV2 ? { API_STATUS_V2: 'true' } : {});
  const res = await app.request(`/api${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) }, env);
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { parsed = { raw: text }; }
  return { status: res.status, headers: res.headers, body: parsed };
}

/** The fixture the contract describes, built with the real tables and routes. */
async function fixture(withEditor: boolean): Promise<Record<string, number>> {
  const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner', email_verified_at: new Date() });
  const editor = await insertUser({ keycloak_id: 'editor', email: 'editor@example.com', name: 'editor', email_verified_at: new Date() });
  const trip = await insertTrip(owner.id, { name: 'Kansai' });
  if (withEditor) {
    await testPool().query(
      `INSERT INTO trip_collaborators (trip_id, user_id, role, status, invited_by) VALUES ($1, $2, 'editor', 'accepted', $3)`,
      [trip.id, editor.id, owner.id],
    );
  }
  const dest = await insertDestination(trip.id, { city_name: 'Kyoto', order_index: 0 });
  const dest2 = await insertDestination(trip.id, { city_name: 'Osaka', order_index: 1 });
  await insertHotel(dest.id, { name: 'Hotel' });
  const day = await insertDay(dest.id, { date: '2026-03-01', order_index: 0 });
  const day2 = await insertDay(dest.id, { date: '2026-03-02', order_index: 1 });
  const act = await insertActivity(day.id, { name: 'Fushimi Inari', order_index: 0 });
  const act2 = await insertActivity(day.id, { name: 'Gion', order_index: 1 });
  const bank = await insertBankPlace(trip.id, { name: 'Nanzen-ji' });
  const leg = await send('POST', `/trips/${trip.id}/transits`, 'owner', {}, { mode: 'train', from_destination_id: dest.id, to_destination_id: dest2.id });
  expect(leg.status, JSON.stringify(leg.body)).toBe(201);
  expect((await send('PUT', `/trips/${trip.id}/budget`, 'owner', {}, { base_currency: 'EUR' })).status).toBe(200);
  expect((await send('PUT', `/trips/${trip.id}/budget/rates/USD`, 'owner', {}, { rate_e8: 90_000_000, as_of: '2026-02-01' })).status).toBe(200);
  const expense = await send('POST', `/trips/${trip.id}/expenses`, 'owner', {}, { kind: 'planned', category: 'food', description: 'Dinner', amount_minor: 5000, currency: 'EUR' });
  expect(expense.status, JSON.stringify(expense.body)).toBe(201);
  return {
    trip: trip.id, dest: dest.id, dest2: dest2.id, day: day.id, day2: day2.id, act: act.id, act2: act2.id, bank: bank.id,
    leg: (leg.body['data'] as { id: number }).id, expense: (expense.body['data'] as { id: number }).id,
  };
}

function fill<T>(value: T, ids: Record<string, number>): T {
  if (typeof value === 'string') {
    const whole = /^\{(\w+)\}$/.exec(value);
    if (whole && whole[1]! in ids) return ids[whole[1]!] as unknown as T;
    return value.replace(/\{(\w+)\}/g, (_, k: string) => String(ids[k] ?? `{${k}}`)) as unknown as T;
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, ids)) as unknown as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, ids)])) as T;
  return value;
}

type Snapshot = Record<string, unknown> | null;

/** The row as the owner reads it back through the API (null = gone), its children left out. */
async function observe(row: Row, ids: Record<string, number>): Promise<Snapshot> {
  const strip = (o: unknown, ...keys: string[]): Snapshot => {
    if (!o) return null;
    const copy = { ...(o as Record<string, unknown>) };
    for (const k of keys) delete copy[k];
    return copy;
  };
  if (row === 'budget') return (await send('GET', `/trips/${ids.trip}/budget`, 'owner')).body['data'] as Snapshot;
  if (row === 'expense') {
    const list = (await send('GET', `/trips/${ids.trip}/expenses`, 'owner')).body['data'] as Array<{ id: number }>;
    return (list.find((e) => e.id === ids.expense) as Snapshot | undefined) ?? null;
  }
  const res = await send('GET', `/trips/${ids.trip}`, 'owner');
  if (res.status === 404) return null;
  const trip = res.body['data'] as Record<string, unknown> & {
    destinations: Array<Record<string, unknown> & { id: number; hotel: unknown; days: Array<{ id: number; activities: Array<{ id: number }> }> }>;
    transits: Array<{ id: number }>;
    bank: Array<{ id: number }>;
  };
  const dest = trip.destinations.find((d) => d.id === ids.dest);
  if (row === 'trip') return strip(trip, 'destinations', 'transits');
  if (row === 'destination') return strip(dest, 'days', 'hotel');
  if (row === 'hotel') return strip(dest?.hotel);
  if (row === 'transit') return strip(trip.transits.find((l) => l.id === ids.leg));
  if (row === 'bank') return strip(trip.bank.find((b) => b.id === ids.bank));
  const days = trip.destinations.flatMap((d) => d.days);
  if (row === 'day') return strip(days.find((d) => d.id === ids.day), 'activities');
  if (row === 'dayOrder') {
    // The order of the places of {day} and its own version (SV-04).
    const day = days.find((d) => d.id === ids.day) as ({ order_version: number; activities: Array<{ id: number }> } | undefined);
    return day ? { version: day.order_version, order: day.activities.map((a) => a.id) } : null;
  }
  return strip(days.flatMap((d) => d.activities).find((a) => a.id === ids.act));
}

function header(token: Scenario['ifMatch'], version: number): Record<string, string> {
  if (token === null) return {};
  return { 'If-Match': { current: `"${version}"`, weak: `W/"${version}"`, stale: `"${version + 7}"`, malformed: '7' }[token] };
}

describe('contracts/api-preconditions.json against the real handlers (QA-01)', () => {
  it('names every write the backend guards with If-Match', () => {
    expect(contract.writes.length).toBeGreaterThan(0);
    for (const w of contract.writes) expect(contract.policies[w.policy]?.length, w.id).toBeGreaterThan(0);
  });

  for (const [phase, on] of [['API_STATUS_V2 off', false], ['API_STATUS_V2 on', true]] as const) {
    for (const write of contract.writes) {
      for (const s of contract.policies[write.policy]) {
        it(`${phase}: ${write.id} (${write.policy}): ${s.id}`, async () => {
          statusV2 = on;
          const ids = await fixture(s.as !== 'owner');
          const before = await observe(write.row, ids);
          expect(before, 'the fixture has the row').not.toBeNull();
          const version = Number(before!['version'] ?? 1);
          const res = await send(write.method, fill(write.path, ids), s.as === 'editor' ? 'editor' : 'owner', header(s.ifMatch, version), write.body === undefined ? undefined : fill(write.body, ids));
          const after = await observe(write.row, ids);

          expect(res.status, JSON.stringify(res.body)).toBe(on ? (s.statusV2 ?? s.status) : s.status);
          if (s.code) expect(res.body['code']).toBe(s.code);
          if (!s.written) expect(after, 'nothing written').toEqual(before);
          else if (write.deletes) expect(after, 'deleted').toBeNull();
          else expect(after, 'written').not.toEqual(before);
          if (s.written && !write.deletes && s.version) {
            expect(Number(after!['version'])).toBe(s.version === 'bumped' ? version + 1 : version);
          }
          const success = res.status >= 200 && res.status < 300;
          if (write.etag && success) expect(res.headers.get('etag'), 'the new version as ETag').toBe(`"${String(after!['version'])}"`);
          else expect(res.headers.get('etag'), 'no ETag').toBeNull();
        });
      }
    }
  }
});
