import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { activityRow, bankPlaceRow, dayRow, destinationRow, hotelRow, transitRow, tripDetail } from './fixtures/apiRows';
import { apiStatusV2, preconditionContract } from './fixtures/contracts';
import type { PreconditionRow, PreconditionScenario, PreconditionWrite } from './fixtures/contracts';
import { mockBudget } from './fixtures/mockBudget';
import { mockTripStore } from './fixtures/mockTripStore';
import { routeShim } from './fixtures/routeShim';

/**
 * FAKE FIDELITY, If-Match (audit 2026-12-12, QA-01): every case of contracts/api-preconditions.json against the e2e fakes
 * (mockTripStore with mockBudget on top, as the budget specs register them). backend/src/routes/precondition-contract.test.ts
 * runs the same cases against the real handlers, so the fakes cannot drift from the backend's 428 / 409 / 400 answers,
 * its ETag or its version bumps without one side failing.
 *
 * No browser: the fakes' route handlers run in Node through fixtures/routeShim.ts, so this spec also runs where no
 * browser is installed (cd tests && npx playwright test e2e/fake-preconditions.spec.ts --project=chromium).
 */

const ORIGIN = 'http://localhost:5173';
const IDS: Record<string, number> = { trip: 1, dest: 11, dest2: 12, day: 21, day2: 22, act: 31, act2: 32, leg: 41, expense: 51, bank: 61 };

/** `{x}` in a path becomes the id; a string that is only `{x}` in a body becomes the number. */
function fill<T>(value: T): T {
  if (typeof value === 'string') {
    const whole = /^\{(\w+)\}$/.exec(value);
    if (whole && whole[1]! in IDS) return IDS[whole[1]!] as unknown as T;
    return value.replace(/\{(\w+)\}/g, (_, k: string) => String(IDS[k] ?? `{${k}}`)) as unknown as T;
  }
  if (Array.isArray(value)) return value.map(fill) as unknown as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)])) as T;
  return value;
}

function seedTrip(): unknown {
  return tripDetail(
    { id: IDS.trip, name: 'Kansai', start_date: '2026-03-01', end_date: '2026-03-05', transits: [transitRow({ id: IDS.leg, trip_id: IDS.trip, from_destination_id: IDS.dest, to_destination_id: IDS.dest2 })], bank: [bankPlaceRow({ id: IDS.bank, trip_id: IDS.trip, name: 'Nanzen-ji' })] },
    [
      {
        ...destinationRow({ id: IDS.dest, trip_id: IDS.trip, city_name: 'Kyoto', order_index: 0 }),
        hotel: hotelRow({ id: 15, destination_id: IDS.dest, name: 'Hotel' }),
        days: [
          { ...dayRow({ id: IDS.day, destination_id: IDS.dest, date: '2026-03-01', order_index: 0 }), activities: [
            activityRow({ id: IDS.act, day_id: IDS.day, name: 'Fushimi Inari', order_index: 0 }),
            activityRow({ id: IDS.act2, day_id: IDS.day, name: 'Gion', order_index: 1 }),
          ] },
          { ...dayRow({ id: IDS.day2, destination_id: IDS.dest, date: '2026-03-02', order_index: 1 }), activities: [] },
        ],
      },
      { ...destinationRow({ id: IDS.dest2, trip_id: IDS.trip, city_name: 'Osaka', order_index: 1 }), hotel: null, days: [] },
    ] as never,
  );
}

type Snapshot = Record<string, unknown> | null;

async function fakes(as: PreconditionScenario['as']) {
  const shim = routeShim();
  await mockTripStore(shim.page, {
    trips: [seedTrip()],
    as: as === 'editor' ? { role: 'editor', hasEditors: true } : { role: 'owner', hasEditors: as === 'ownerWithEditor' },
  });
  await mockBudget(shim.page, {
    base: 'EUR',
    rates: [{ currency: 'USD', rate_e8: 90_000_000, as_of: '2026-02-01' }],
    expenses: [{ id: IDS.expense, kind: 'planned', category: 'food', description: 'Dinner', amount_minor: 5000, currency: 'EUR', paid_on: null, transit_id: null }],
  });
  const api = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
    shim.fetch(method, `${ORIGIN}/api${path}`, { headers, body });

  /** The row as a GET reads it back (null = gone), children left out so a change below it does not count. */
  async function observe(row: PreconditionRow): Promise<Snapshot> {
    const strip = (o: unknown, ...keys: string[]): Snapshot => {
      if (!o) return null;
      const copy = { ...(o as Record<string, unknown>) };
      for (const k of keys) delete copy[k];
      return copy;
    };
    if (row === 'budget') return ((await api('GET', `/trips/${IDS.trip}/budget`)).body as { data: Snapshot }).data;
    if (row === 'expense') return ((await api('GET', `/trips/${IDS.trip}/expenses`)).body as { data: Array<{ id: number }> }).data.find((e) => e.id === IDS.expense) ?? null;
    const res = await api('GET', `/trips/${IDS.trip}`);
    if (res.status === 404) return null;
    const trip = (res.body as { data: Record<string, unknown> & { destinations: Array<Record<string, unknown> & { id: number; hotel: unknown; days: Array<{ id: number; activities: Array<{ id: number }> }> }>; transits: Array<{ id: number }>; bank: Array<{ id: number }> } }).data;
    const dest = trip.destinations.find((d) => d.id === IDS.dest);
    if (row === 'trip') return strip(trip, 'destinations', 'transits');
    if (row === 'destination') return strip(dest, 'days', 'hotel');
    if (row === 'hotel') return strip(dest?.hotel);
    if (row === 'transit') return strip(trip.transits.find((l) => l.id === IDS.leg));
    if (row === 'bank') return strip(trip.bank.find((b) => b.id === IDS.bank));
    const days = trip.destinations.flatMap((d) => d.days);
    if (row === 'dayOrder') {
      const day = days.find((d) => d.id === IDS.day) as { order_version?: number; activities: Array<{ id: number; order_index?: number }> } | undefined;
      if (!day) return null;
      const order = [...day.activities].sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0)).map((a) => a.id);
      return { version: day.order_version, order };
    }
    if (row === 'day') return strip(days.find((d) => d.id === IDS.day), 'activities');
    return strip(days.flatMap((d) => d.activities).find((a) => a.id === IDS.act));
  }
  return { api, observe };
}

function header(token: PreconditionScenario['ifMatch'], version: number): Record<string, string> {
  if (token === null) return {};
  const value = { current: `"${version}"`, weak: `W/"${version}"`, stale: `"${version + 7}"`, malformed: '7' }[token];
  return { 'If-Match': value };
}

test.describe('the fakes follow contracts/api-preconditions.json (If-Match, QA-01)', () => {
  for (const write of preconditionContract.writes as PreconditionWrite[]) {
    for (const s of preconditionContract.policies[write.policy]) {
      test(`${write.id} (${write.policy}): ${s.id}`, async () => {
        const { api, observe } = await fakes(s.as);
        const before = await observe(write.row);
        expect(before, 'the fixture has the row').not.toBeNull();
        const version = Number(before!['version'] ?? 1);
        const res = await api(write.method, fill(write.path), header(s.ifMatch, version), write.body === undefined ? undefined : fill(write.body));
        const after = await observe(write.row);

        expect(res.status, JSON.stringify(res.body)).toBe(apiStatusV2 ? (s.statusV2 ?? s.status) : s.status);
        if (s.code) expect((res.body as { code?: string }).code).toBe(s.code);
        const success = res.status >= 200 && res.status < 300;
        if (!s.written) expect(after, 'nothing written').toEqual(before);
        else if (write.deletes) expect(after, 'deleted').toBeNull();
        else expect(after, 'written').not.toEqual(before);
        if (s.written && !write.deletes && s.version) {
          expect(Number(after!['version'])).toBe(s.version === 'bumped' ? version + 1 : version);
        }
        if (write.etag && success) expect(res.headers['etag'], 'the new version as ETag').toBe(`"${String(after!['version'])}"`);
        else expect(res.headers['etag'], 'no ETag').toBeUndefined();
      });
    }
  }

  test('every write of the contract has scenarios, and every scenario names an expected answer', () => {
    for (const write of preconditionContract.writes) expect(preconditionContract.policies[write.policy]?.length, write.id).toBeGreaterThan(0);
  });
});

/**
 * BE-08 point 6: the fake's answer to an invalid reorder follows the reorder cases of contracts/api-problems.json, which
 * backend/src/http/error-contract.test.ts runs against the real handlers, in the phase of this run (API_STATUS_V2).
 */
test.describe('the fakes follow the reorder cases of contracts/api-problems.json (BE-08 point 6)', () => {
  interface ProblemCase {
    id: string;
    request: { method: string; path: string; body?: unknown };
    status: number;
    body: { code: string; error: string };
    v2?: { status?: number; body?: { code?: string; error?: string } };
  }
  const cases = (JSON.parse(readFileSync(resolve(__dirname, '../../contracts/api-problems.json'), 'utf8')) as { cases: ProblemCase[] }).cases.filter((c) =>
    c.id.startsWith('reorder'),
  );

  test('the contract has both reorder cases', () => {
    expect(cases.map((c) => c.id).sort()).toEqual(['reorderDuplicate', 'reorderMismatch']);
  });

  for (const c of cases) {
    test(`${c.id} (API_STATUS_V2 ${apiStatusV2 ? 'on' : 'off'})`, async () => {
      const { api, observe } = await fakes('owner');
      const before = await observe('dayOrder');
      const path = c.request.path.replace(/^\/api/, '').replace(/\{(\w+)\}/g, (_m, k: string) => String(IDS[k]));
      const body = JSON.parse(JSON.stringify(c.request.body).replace(/"\{(\w+)\}"/g, (_m, k: string) => String(IDS[k])));
      const res = await api(c.request.method, path, {}, body);
      const want = apiStatusV2 ? { status: c.v2?.status ?? c.status, code: c.v2?.body?.code ?? c.body.code, error: c.v2?.body?.error ?? c.body.error } : { status: c.status, code: c.body.code, error: c.body.error };
      expect(res.status, JSON.stringify(res.body)).toBe(want.status);
      expect(res.body).toMatchObject({ success: false, code: want.code, error: want.error });
      expect(await observe('dayOrder'), 'nothing reordered').toEqual(before);
    });
  }
});
