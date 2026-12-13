import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { closeDbPools } from '../db';
import { call } from '../test-utils/app';
import { closeTestPool, resetDb, testEnv, testPool } from '../test-utils/db';
import { __resetRateLimitsForTests, __setRateLimitingEnabledForTests } from '../middleware/rate-limit';
import { sanitizePath, sanitizeText, stripUrlTails } from '../observability/client-errors';

// CLIENTERR-01: real route + real Postgres. No auth mock: the endpoint is unauthenticated on purpose.

const post = (body: unknown, headers: Record<string, string> = {}) =>
  call('POST', '/api/client-errors', { body, headers, env: testEnv() });
const valid = { kind: 'error', message: 'x is not a function', stack: 'TypeError: x\n    at f (https://app.example/assets/a.js:10:5)', path: '/dashboard.html' };

async function rows() {
  const { rows: r } = await testPool().query('SELECT * FROM client_errors ORDER BY id');
  return r as { id: number; created_at: Date; kind: string; message: string; stack: string | null; path: string }[];
}

beforeEach(resetDb);
afterEach(() => __setRateLimitingEnabledForTests(false));
afterAll(async () => {
  await closeDbPools();
  await closeTestPool();
});

describe('POST /api/client-errors', () => {
  it('204, no body, no cookie, not cacheable; stores the four fields and nothing else', async () => {
    const res = await post(valid);
    expect(res.status).toBe(204);
    const raw = await (await import('../index')).default.request(
      '/api/client-errors',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(valid) },
      testEnv(),
    );
    expect(raw.headers.get('set-cookie')).toBeNull();
    expect(raw.headers.get('cache-control')).toBe('no-store');
    expect(await raw.text()).toBe('');

    const [row] = await rows();
    expect(row).toMatchObject({ kind: 'error', message: 'x is not a function', path: '/dashboard.html' });
    expect(row!.stack).toContain('at f (https://app.example/assets/a.js:10:5)');
    const cols = await testPool().query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'client_errors' ORDER BY ordinal_position`,
    );
    expect(cols.rows.map((c) => c.column_name)).toEqual(['id', 'created_at', 'kind', 'message', 'stack', 'path']);
  });

  it('a report without a stack is fine', async () => {
    expect((await post({ kind: 'unhandledrejection', message: 'nope', path: '/trip.html' })).status).toBe(204);
    expect((await rows())[0]).toMatchObject({ kind: 'unhandledrejection', stack: null });
  });

  it('cookies and tokens sent with the request are neither read nor stored', async () => {
    const res = await post(valid, {
      Cookie: 'session=SECRETCOOKIE123',
      Authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJraWMifQ.c2lnbmF0dXJl',
      'X-Forwarded-For': '203.0.113.9',
      'User-Agent': 'Mozilla/5.0 PrivateAgent',
    });
    expect(res.status).toBe(204);
    const dump = JSON.stringify(await rows());
    for (const leak of ['SECRETCOOKIE123', 'eyJhbGci', '203.0.113.9', 'PrivateAgent']) expect(dump, leak).not.toContain(leak);
  });

  it('works signed out and also with a garbage token (it never looks at it)', async () => {
    expect((await post(valid, { Authorization: 'Bearer not-a-jwt' })).status).toBe(204);
    expect(await rows()).toHaveLength(1);
  });
});

describe('closed schema and size cap', () => {
  it.each([
    ['an extra field (a URL with a query)', { ...valid, url: 'https://app.example/x?code=abc' }],
    ['an extra field (user agent)', { ...valid, ua: 'Mozilla' }],
    ['an extra field (e-mail)', { ...valid, email: 'a@example.com' }],
    ['an unknown kind', { ...valid, kind: 'console' }],
    ['no kind', { message: 'm', path: '/' }],
    ['no path', { kind: 'error', message: 'm' }],
    ['an empty path', { ...valid, path: '' }],
    ['a message that is not text', { ...valid, message: { toString: 'x' } }],
    ['a message past the cap', { ...valid, message: 'm'.repeat(2001) }],
    ['a stack past the cap', { ...valid, stack: 's'.repeat(8001) }],
  ])('422 and nothing stored: %s', async (_name, body) => {
    const res = await post(body);
    expect(res.status).toBe(422);
    expect(await rows()).toEqual([]);
  });

  it('413 over 8 KB, before anything is parsed or stored', async () => {
    const res = await post({ ...valid, stack: 's'.repeat(9000) });
    expect(res.status).toBe(413);
    expect(await rows()).toEqual([]);
  });

  it('a body that is not JSON is refused', async () => {
    const res = await call('POST', '/api/client-errors', { rawBody: '{nope', env: testEnv() });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(await rows()).toEqual([]);
  });
});

describe('what is stored is cut and scrubbed on the server', () => {
  it('the query and fragment of every URL in the text are removed, line and column kept', async () => {
    await post({
      kind: 'error',
      message: 'Failed to load https://api.example/api/x?code=OIDCCODE&state=S#frag now',
      stack: 'Error: boom\n    at a (https://app.example/assets/m.js?v=123:7:9)\n    at b (https://app.example/trip.html?slug=11111111-2222-3333-4444-555555555555:1:1)',
      path: '/trip.html',
    });
    const [row] = await rows();
    const dump = `${row!.message}\n${row!.stack}`;
    for (const leak of ['OIDCCODE', 'state=S', 'frag', 'v=123', 'slug=', '11111111-2222']) expect(dump, leak).not.toContain(leak);
    expect(row!.message).toBe('Failed to load https://api.example/api/x now');
    expect(row!.stack).toContain('at a (https://app.example/assets/m.js:7:9)');
    expect(row!.stack).toContain('at b (https://app.example/trip.html:1:1)');
  });

  it('e-mail addresses, JWTs, bearer credentials and 6-digit codes are scrubbed', async () => {
    await post({
      kind: 'unhandledrejection',
      message: 'Request for alice@example.com failed: Bearer abc.def.ghi code 123456 jwt eyJhbGciOiJIUzI1NiJ9.eyJhIjoiYiJ9.c2ln',
      stack: 'at user bob@example.org',
      path: '/dashboard.html',
    });
    const [row] = await rows();
    const dump = `${row!.message}\n${row!.stack}`;
    for (const leak of ['alice@', 'bob@', 'abc.def.ghi', '123456', 'eyJhbGci']) expect(dump, leak).not.toContain(leak);
  });

  it('message and stack are clipped to 300 and 2000 characters', async () => {
    await post({ kind: 'error', message: 'm'.repeat(1500), stack: 'frame\n'.repeat(600), path: '/' });
    const [row] = await rows();
    expect(row!.message).toHaveLength(300);
    expect(row!.stack!.length).toBeLessThanOrEqual(2000);
  });

  it('the page path loses its query and generalises ids (a share slug is a capability)', async () => {
    await post({ ...valid, path: '/public/11111111-2222-3333-4444-555555555555/trip.html?token=zzz#x' });
    expect((await rows())[0]!.path).toBe('/public/:id/trip.html');
  });

  it('the database refuses a path with a query or fragment even if the app were wrong', async () => {
    const pool = testPool();
    await expect(pool.query(`INSERT INTO client_errors (kind, message, path) VALUES ('error', 'm', '/a?b=1')`)).rejects.toThrow(/path_check/);
    await expect(pool.query(`INSERT INTO client_errors (kind, message, path) VALUES ('error', 'm', '/a#b')`)).rejects.toThrow(/path_check/);
    await expect(pool.query(`INSERT INTO client_errors (kind, message, path) VALUES ('error', 'm', 'https://x/a')`)).rejects.toThrow(/path_check/);
    await expect(pool.query(`INSERT INTO client_errors (kind, message, path) VALUES ('console', 'm', '/a')`)).rejects.toThrow(/kind_check/);
  });
});

describe('rate limiting', () => {
  it('429 with Retry-After after 10 reports per client in 15 minutes; nothing more is stored', async () => {
    __setRateLimitingEnabledForTests(true);
    __resetRateLimitsForTests();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await post(valid)).status);
    expect(statuses.filter((s) => s === 204)).toHaveLength(10);
    expect(statuses.slice(10)).toEqual([429, 429]);
    expect(await rows()).toHaveLength(10);
  });
});

describe('sanitizers', () => {
  it.each([
    ['/dashboard.html', '/dashboard.html'],
    ['/tplan/trip.html?id=5#top', '/tplan/trip.html'],
    ['/trips/12345678', '/trips/:id'],
    ['/trips/42', '/trips/42'],
    ['/s/0123456789abcdef0123', '/s/:id'],
    ['//evil.example/x', '/'],
    ['https://evil.example/x', '/'],
    ['relative/path', '/'],
    ['/a b/c', '/:x/c'],
    ['/', '/'],
    ['/%E3%81%82', '/%E3%81%82'],
  ])('sanitizePath(%j) = %j', (input, expected) => {
    expect(sanitizePath(input)).toBe(expected);
  });

  it('sanitizePath never exceeds 200 characters', () => {
    expect(sanitizePath('/' + 'a'.repeat(900)).length).toBeLessThanOrEqual(200);
  });

  it.each([
    ['see https://x.example/a?b=1&c=2 end', 'see https://x.example/a end'],
    ['at f (https://x.example/a.js?v=1:10:5)', 'at f (https://x.example/a.js:10:5)'],
    ['at f (https://x.example/a.js#h:3:4)', 'at f (https://x.example/a.js:3:4)'],
    ['no url here', 'no url here'],
  ])('stripUrlTails(%j)', (input, expected) => {
    expect(stripUrlTails(input)).toBe(expected);
  });

  it('control characters become spaces and hostile length does not blow up', () => {
    expect(sanitizeText('a\u0000b\u001bc', 50)).toBe('a b c');
    const t0 = Date.now();
    expect(sanitizeText('a'.repeat(200_000) + '@', 300).length).toBeLessThanOrEqual(300);
    expect(Date.now() - t0).toBeLessThan(500);
  });
});
