import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));
vi.mock('../auth/otp-email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/otp-email')>()),
  deliverEmail: async () => {},
}));

import { closeDbPools } from '../db';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { call } from '../test-utils/app';
import { closeTestPool, insertUser, resetDb, testEnv } from '../test-utils/db';
import { responseChecks } from '../test-utils/response-contract';
import type { Env } from '../types';

// Ficha 08: one walk through the main routes, as owner and as a collaborator, with API_STATUS_V2 off and on. Every
// answer goes through call(), which checks it against the OpenAPI document (test-utils/response-contract.ts): this file
// makes sure the richest bodies (a full trip with a hotel, a leg, a bank idea, an expense; the shared view; the paged
// lists) are among the ones checked, and that the check ran.

beforeEach(async () => {
  await resetDb();
  __resetRateLimitsForTests();
  __setRateLimitingEnabledForTests(false);
});
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

async function ok(method: string, path: string, opts: Parameters<typeof call>[2] = {}) {
  const res = await call(method, path, opts);
  expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
  return res.body['data'] as Record<string, unknown> & { id: number };
}

async function walk(env: Env) {
  const sub = 'owner';
  for (const who of [sub, 'editor']) await insertUser({ keycloak_id: who, email: `${who}@example.com`, name: who, email_verified_at: new Date() });
  await ok('GET', '/api/users/me', { sub, env });
  const trip = await ok('POST', '/api/trips', { sub, env, body: { name: 'Kansai', start_date: '2026-03-01', end_date: '2026-03-05', countries: ['JP'] } });
  const T = `/api/trips/${trip.id}`;
  const kyoto = await ok('POST', `${T}/destinations`, { sub, env, body: { city_name: 'Kyoto', country: 'Japan', lat: 35.0116, lng: 135.7681, start_date: '2026-03-01', end_date: '2026-03-03' } });
  const nara = await ok('POST', `${T}/destinations`, { sub, env, body: { city_name: 'Nara', country: 'Japan' } });
  const D = `${T}/destinations/${kyoto.id}`;
  const day = await ok('POST', `${D}/days`, { sub, env, body: { date: '2026-03-01', label: 'Temples', color_hex: '#A1B2C3' } });
  const Y = `${D}/days/${day.id}`;
  await ok('POST', `${Y}/activities`, { sub, env, body: { name: 'Kinkaku-ji', time: '09:00', lat: 35.0394, lng: 135.7292, notes: 'Early' } });
  await ok('POST', `${Y}/activities`, { sub, env, body: { name: 'Ryoan-ji' } });
  await ok('PUT', `${D}/hotel`, { sub, env, body: { name: 'Ryokan', url: 'https://example.com/ryokan', check_in_date: '2026-03-01', check_out_date: '2026-03-03' } });
  await ok('POST', `${T}/transits`, {
    sub,
    env,
    body: { from_destination_id: kyoto.id, to_destination_id: nara.id, mode: 'train', depart_at: '2026-03-03T09:30', arrive_at: '2026-03-03T10:15', reference_code: 'ABC123', price_minor: 72000, price_currency: 'JPY' },
  });
  await ok('POST', `${T}/bank`, { sub, env, body: { name: 'Nanzen-ji', lat: 35.011, lng: 135.794 } });
  await ok('PUT', `${T}/budget`, { sub, env, body: { base_currency: 'JPY' } });
  await ok('PUT', `${T}/budget/rates/USD`, { sub, env, body: { rate_e8: 15_000_000_000, as_of: '2026-03-01' } });
  await ok('POST', `${T}/expenses`, { sub, env, body: { kind: 'actual', category: 'food', description: 'Ramen', amount_minor: 1200, currency: 'JPY', paid_on: '2026-03-01' } });

  // An editor: the shared list, the trip without booking data, the members view.
  await ok('POST', `${T}/collaborators`, { sub, env, body: { email: 'editor@example.com', role: 'editor' } });
  const [invitation] = (await call('GET', '/api/trips/invitations', { sub: 'editor', env })).body['data'] as Array<{ id: number }>;
  await ok('POST', `/api/trips/invitations/${invitation!.id}/accept`, { sub: 'editor', env });
  await ok('GET', '/api/trips/shared', { sub: 'editor', env });
  await ok('GET', T, { sub: 'editor', env });
  await ok('GET', `${T}/collaborators`, { sub: 'editor', env });

  for (const path of [T, `${T}/destinations`, `${D}/days`, `${Y}/activities`, `${D}/hotel`, `${T}/transits`, `${T}/bank`, `${T}/budget`, `${T}/expenses`, `${T}/collaborators`, '/api/trips', '/api/users/me/trips']) {
    await ok('GET', path, { sub, env });
  }
  await ok('GET', '/api/users/me/export', { sub, env });
}

describe('the main routes answer what the OpenAPI document says (ficha 08)', () => {
  it.each([
    ['without API_STATUS_V2', {}],
    ['with API_STATUS_V2', { API_STATUS_V2: 'true' }],
  ])('%s', async (_name, flag) => {
    const before = responseChecks.bodies;
    await walk({ ...testEnv(), ...flag } as Env);
    // Every call above but the invitation list (read raw) went through a schema: the check is not vacuous.
    expect(responseChecks.bodies - before).toBeGreaterThanOrEqual(30);
  });

  it('a paged list carries next_cursor and still matches (API_STATUS_V2)', async () => {
    const env = { ...testEnv(), API_STATUS_V2: 'true' } as Env;
    await insertUser({ keycloak_id: 'owner', email: 'owner@example.com', name: 'owner', email_verified_at: new Date() });
    for (const name of ['A', 'B', 'C']) await ok('POST', '/api/trips', { sub: 'owner', env, body: { name } });
    const page = await call('GET', '/api/trips?limit=2', { sub: 'owner', env });
    expect(page.status).toBe(200);
    expect(typeof page.body['next_cursor']).toBe('string');
  });
});
