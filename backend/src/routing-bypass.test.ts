import { describe, it, expect } from 'vitest';
import app from './index';
import { testEnv } from './test-utils/db';

// A4 (docs/audits/2026-12-12-auditoria-completa): hono <= 4.13.15 let the RegExpRouter skip wildcard middleware
// (`use('*', authMiddleware, ...)`) for paths with an encoded line terminator (GHSA-h7mg-cq63-vhpq). Every private
// route is protected by such a middleware, so a path like that must still be refused without a token.
describe('A4: an encoded line terminator in the path does not skip the auth middleware', () => {
  it.each([
    '/api/trips%0A',
    '/api/trips%0D',
    '/api/trips%0D/1',
    '/api/trips/1%0A',
    '/api/trips/1%0D%0A',
    '/api/users/me%0A',
    '/api/trips/1/collaborators%0A',
    '/api/geocode%0A?q=Kyoto',
  ])('%s without a token is never 2xx and never reaches a handler', async (path) => {
    const res = await app.request(path, {}, testEnv());
    expect(res.status >= 200 && res.status < 300, `${path} answered ${res.status}`).toBe(false);
    expect([401, 404]).toContain(res.status);
  });

  it.each(['/api/trips', '/api/trips/1', '/api/users/me'])('%s without a token is 401 (control)', async (path) => {
    expect((await app.request(path, {}, testEnv())).status).toBe(401);
  });
});
