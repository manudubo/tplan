// SV-06 (docs/audits/2026-12-12-auditoria-completa, annex 12): the third-party proxies (geocode, suggestions,
// city feed) apply the same account checks as every other private route: a token older than the security epoch
// (RI-01) is 401 token_revoked and an account being deleted (ACC-01) is 409 account_deleting, before anything
// leaves for a third party.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index';
import type { Env } from '../../src/types';
import { __resetCityFeedForTests } from '../../src/routes/city-feed';
import { __resetGeocoderForTests } from '../../src/routes/geocode';
import { __resetSuggestionsForTests } from '../../src/routes/suggestions';
import { createSigner, createTestDatabase, installFakeNetwork, makeEnv, makeUser, sql, type Signer } from './harness';

let signer: Signer;
let dbUrl = '';
let upstream: string[] = [];
const env = (): Env => makeEnv(dbUrl, { ENVIRONMENT: 'production', NOMINATIM_CONTACT: 'owner@example.org' });

const ROUTES = [
  ['geocode', '/api/geocode?q=Kyoto'],
  ['suggestions', '/api/suggestions?lat=35&lng=135'],
  ['city feed', '/api/city-feed?kind=news&city=Kyoto'],
] as const;

async function call(path: string, token: string) {
  const res = await app.request(path, { headers: { Authorization: `Bearer ${token}` } }, env());
  return { status: res.status, body: (await res.json()) as { code?: string } };
}

beforeAll(async () => {
  dbUrl = await createTestDatabase('proxy_revocation');
  signer = await createSigner();
});

beforeEach(() => {
  installFakeNetwork([signer]);
  const harnessFetch = globalThis.fetch;
  upstream = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (!u.hostname.endsWith('.test') && u.hostname !== '127.0.0.1') {
      upstream.push(u.hostname);
      return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return harnessFetch(input, init);
  });
  __resetCityFeedForTests();
  __resetGeocoderForTests({ sleep: async () => {} });
  __resetSuggestionsForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SV-06: the proxies honour the token epoch and the deletion state', () => {
  it.each(ROUTES)('%s: a token issued before the epoch is 401 token_revoked and nothing goes upstream', async (_name, path) => {
    const u = await makeUser(signer, { iat: Math.floor(Date.now() / 1000) - 120 });
    // First contact provisions the row; then the epoch moves past the token (as a recovery does).
    const first = await call(path, u.token);
    expect(first.status).not.toBe(401);
    await sql(dbUrl, `update users set tokens_valid_after = now() where keycloak_id = $1`, [u.sub]);
    upstream = [];
    const after = await call(path, u.token);
    expect(after.status).toBe(401);
    expect(after.body.code).toBe('token_revoked');
    expect(upstream).toEqual([]);
  });

  it.each(ROUTES)('%s: an account being deleted is 409 account_deleting and nothing goes upstream', async (_name, path) => {
    const u = await makeUser(signer);
    await call(path, u.token);
    await sql(dbUrl, `update users set deletion_state = 'deleting' where keycloak_id = $1`, [u.sub]);
    upstream = [];
    const after = await call(path, u.token);
    expect(after.status).toBe(409);
    expect(after.body.code).toBe('account_deleting');
    expect(upstream).toEqual([]);
  });
});
