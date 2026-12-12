import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { authMiddleware } from '../middleware/auth';
import { __resetJwksCacheForTests } from './keycloak';
import { fullAccessParties, missingScope, requiredScope, SCOPES } from './scopes';
import { TEST_ENV, generateTestKey, jwksBody, jwksFetchStub, signJwt, validClaims, type TestKey } from './jwt-test-fixtures';
import type { Env, ContextVariables } from '../types';
import { problemViolations } from '../test-utils/problem';

// IDP-03 / AI-10 (audit 2026-12-12): only the first-party SPA keeps full access; any other accepted client is limited
// to the scopes in its token.

describe('requiredScope', () => {
  it.each([
    ['GET', '/api/trips', SCOPES.read],
    ['HEAD', '/api/trips/1', SCOPES.read],
    ['POST', '/api/trips', SCOPES.write],
    ['PATCH', '/api/trips/1/destinations/2', SCOPES.write],
    ['DELETE', '/api/trips/1', SCOPES.write],
    ['GET', '/api/users/me', SCOPES.account],
    ['DELETE', '/api/users/me', SCOPES.account],
    ['POST', '/api/auth/recovery/start', SCOPES.account],
    ['GET', '/tplan/api/users/me', SCOPES.account],
    ['GET', '/tplan/api/trips', SCOPES.read],
    ['GET', '/api/usersettings', SCOPES.read],
  ])('%s %s -> %s', (method, path, scope) => {
    expect(requiredScope(method, path)).toBe(scope);
  });
});

describe('fullAccessParties', () => {
  it('defaults to every accepted client, so nothing changes until FULL_ACCESS_AZP is set', () => {
    expect(fullAccessParties(TEST_ENV)).toEqual(['japan-trip-frontend']);
    expect(fullAccessParties({ ...TEST_ENV, ALLOWED_AZP: 'japan-trip-frontend, tplan-mcp' })).toEqual(['japan-trip-frontend', 'tplan-mcp']);
    expect(fullAccessParties({ ...TEST_ENV, ALLOWED_AZP: 'japan-trip-frontend,tplan-mcp', FULL_ACCESS_AZP: 'japan-trip-frontend' })).toEqual(['japan-trip-frontend']);
  });

  it('the SPA needs no scope; another client needs the one the request asks for', () => {
    const env = { ...TEST_ENV, ALLOWED_AZP: 'japan-trip-frontend,tplan-mcp', FULL_ACCESS_AZP: 'japan-trip-frontend' };
    expect(missingScope({ azp: 'japan-trip-frontend' }, env, 'DELETE', '/api/users/me')).toBeNull();
    expect(missingScope({ azp: 'tplan-mcp', scope: 'openid tplan:read' }, env, 'GET', '/api/trips')).toBeNull();
    expect(missingScope({ azp: 'tplan-mcp', scope: 'openid tplan:read' }, env, 'POST', '/api/trips')).toBe('tplan:write');
    expect(missingScope({ azp: 'tplan-mcp', scope: 'tplan:read tplan:write' }, env, 'GET', '/api/users/me')).toBe('tplan:account');
    expect(missingScope({ azp: 'tplan-mcp' }, env, 'GET', '/api/trips')).toBe('tplan:read');
    expect(missingScope({ azp: 'tplan-mcp', scope: 'tplan:readx' }, env, 'GET', '/api/trips')).toBe('tplan:read');
  });
});

describe('authMiddleware with scopes', () => {
  const app = new Hono<{ Bindings: Env; Variables: ContextVariables }>();
  app.use('/api/*', authMiddleware);
  app.get('/api/trips', (c) => c.json({ ok: true, sub: c.get('user').sub }));
  app.post('/api/trips', (c) => c.json({ ok: true }));
  const env: Env = { ...TEST_ENV, ALLOWED_AZP: 'japan-trip-frontend,tplan-mcp', FULL_ACCESS_AZP: 'japan-trip-frontend' };

  let key: TestKey;
  beforeAll(async () => {
    key = await generateTestKey('kc-key-1');
  });
  beforeEach(() => {
    __resetJwksCacheForTests();
    vi.stubGlobal('fetch', jwksFetchStub(() => jwksBody(key)).fn);
  });
  afterEach(() => vi.unstubAllGlobals());

  const send = async (method: string, claims: Record<string, unknown>) =>
    app.request('/api/trips', { method, headers: { Authorization: `Bearer ${await signJwt(key, validClaims(claims))}` } }, env);

  it('the SPA reads and writes as before', async () => {
    expect((await send('GET', {})).status).toBe(200);
    expect((await send('POST', {})).status).toBe(200);
  });

  it('a read-only client reads, and a write is 403 insufficient_scope naming the scope', async () => {
    expect((await send('GET', { azp: 'tplan-mcp', scope: 'openid tplan:read' })).status).toBe(200);
    const res = await send('POST', { azp: 'tplan-mcp', scope: 'openid tplan:read' });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, error: 'insufficient_scope', code: 'insufficient_scope' });
    expect(problemViolations(403, res.headers, body)).toEqual([]);
    expect(res.headers.get('www-authenticate')).toBe('Bearer error="insufficient_scope", scope="tplan:write"');
  });

  it('a client with no scope at all gets nothing', async () => {
    expect((await send('GET', { azp: 'tplan-mcp' })).status).toBe(403);
  });
});
