import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));

import app from '../index';
import { closeDbPools } from '../db';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { closeTestPool, insertActivity, insertDay, insertDestination, insertTrip, insertUser, resetDb, testEnv } from '../test-utils/db';
import { problemViolations } from '../test-utils/problem';
import { PROBLEM_CONTENT_TYPE, PROBLEM_MEMBERS, PROBLEM_TYPE_BASE } from './problem';
import type { Env } from '../types';

// RFC 9457 phase 0: contracts/api-problems.json written down once, checked here against the REAL app and in
// frontend/tests/api-problems-contract.test.ts against api/client.ts.

interface Case {
  id: string;
  request: { method: string; path: string; body?: unknown; headers?: Record<string, string>; env?: Partial<Env>; repeat?: number };
  status: number;
  /** BE-08: what changes with API_STATUS_V2 on (the status, body members, the non-empty lists). */
  v2?: { status?: number; body?: Record<string, unknown>; nonEmpty?: string[] };
  headers?: Record<string, string>;
  body: Record<string, unknown>;
  nonEmpty?: string[];
  numbers?: string[];
  absent?: string[];
}

const contract = JSON.parse(readFileSync(resolve(__dirname, '../../../contracts/api-problems.json'), 'utf8')) as {
  typeBase: string;
  contentType: string;
  members: string[];
  cases: Case[];
};

beforeEach(async () => {
  await resetDb();
  __resetRateLimitsForTests();
});
afterEach(() => __setRateLimitingEnabledForTests(false));
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

describe('contracts/api-problems.json matches the code', () => {
  it('the type base, content type and member list are the ones http/problem.ts uses', () => {
    expect(contract.typeBase).toBe(PROBLEM_TYPE_BASE);
    expect(contract.contentType).toBe(PROBLEM_CONTENT_TYPE);
    expect(contract.members).toEqual([...PROBLEM_MEMBERS]);
  });
});

const PHASES = [['off', false], ['on', true]] as const;

describe('every contract case, against the real app (API_STATUS_V2 off and on, BE-08)', () => {
  it.each(PHASES.flatMap(([name, on]) => contract.cases.map((c) => [`${c.id}, API_STATUS_V2 ${name}`, c, on] as const)))('%s', async (_id, c, on) => {
    const v2 = on ? (c.v2 ?? {}) : {};
    const status = v2.status ?? c.status;
    const owner = await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner' });
    const trip = await insertTrip(owner.id);
    const dest = await insertDestination(trip.id);
    const day = await insertDay(dest.id);
    const act = await insertActivity(day.id, { name: 'Kinkaku-ji', order_index: 0 });
    const ids: Record<string, number> = { trip: trip.id, dest: dest.id, day: day.id, act: act.id };
    // A placeholder that is a whole JSON string becomes the number; one inside a string becomes its digits.
    const fill = (s: string) => s.replace(/"\{(\w+)\}"/g, (_m, k: string) => String(ids[k])).replace(/\{(\w+)\}/g, (_m, k: string) => String(ids[k]));

    if (c.request.repeat) __setRateLimitingEnabledForTests(true);
    const env = { ...testEnv({ ...(on ? { API_STATUS_V2: 'true' } : {}), ...c.request.env }), incoming: { socket: { remoteAddress: '198.51.100.90' } } } as unknown as Env;
    const init: RequestInit = {
      method: c.request.method,
      headers: { 'x-test-sub': 'owner', ...(c.request.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...c.request.headers },
      ...(c.request.body !== undefined ? { body: fill(JSON.stringify(c.request.body)) } : {}),
    };
    let res = await app.request(fill(c.request.path), init, env);
    for (let i = 1; i < (c.request.repeat ?? 1); i++) res = await app.request(fill(c.request.path), init, env);

    const body = (await res.json()) as Record<string, unknown>;
    expect(res.status, JSON.stringify(body)).toBe(status);
    expect(res.headers.get('content-type')).toBe(contract.contentType);
    expect(problemViolations(res.status, res.headers, body)).toEqual([]);
    const expected = { ...(JSON.parse(fill(JSON.stringify({ ...c.body, ...v2.body }))) as Record<string, unknown>), status };
    expect(body).toMatchObject(expected);
    for (const m of contract.members) expect(body).toHaveProperty(m);
    for (const m of v2.nonEmpty ?? c.nonEmpty ?? []) expect((body[m] as unknown[]).length, m).toBeGreaterThan(0);
    for (const m of c.numbers ?? []) expect(typeof body[m], m).toBe('number');
    for (const m of c.absent ?? []) expect(body).not.toHaveProperty(m);
    for (const [h, v] of Object.entries(c.headers ?? {})) {
      if (v === '<seconds>') expect(Number(res.headers.get(h)), h).toBeGreaterThan(0);
      else expect(res.headers.get(h), h).toBe(v);
    }
  });
});
