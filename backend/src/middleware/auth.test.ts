import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { authMiddleware, formatJwtRejection } from './auth';
import { __resetJwksCacheForTests } from '../auth/keycloak';
import {
  TEST_ENV,
  TEST_ISSUER,
  b64url,
  generateTestKey,
  jwksBody,
  jwksFetchStub,
  signJwt,
  validClaims,
  type TestKey,
} from '../auth/jwt-test-fixtures';
import type { Env, ContextVariables } from '../types';
import { problemViolations } from '../test-utils/problem';

const app = new Hono<{ Bindings: Env; Variables: ContextVariables }>();
app.use('*', authMiddleware);
app.get('/whoami', (c) => c.json({ sub: c.get('user').sub }));

let key: TestKey;
let attackerKey: TestKey;

// Strings that would reveal Keycloak topology / config if they reached a client.
const SECRETS = [
  TEST_ENV.KEYCLOAK_URL,
  'localhost',
  '8080',
  'realms',
  TEST_ENV.KEYCLOAK_REALM,
  TEST_ENV.VALID_AUDIENCES,
  'expected',
  'issuer',
  'kid',
  'JWKS',
];

async function call(authorization?: string, env: Env = TEST_ENV) {
  const headers: Record<string, string> = {};
  if (authorization !== undefined) headers['Authorization'] = authorization;
  return app.request('/whoami', { headers }, env);
}

/** Asserts the exact generic 401 and returns the raw body for extra checks. */
async function expectGenericRejection(res: Response): Promise<string> {
  expect(res.status).toBe(401);
  const text = await res.text();
  expect(JSON.parse(text)).toMatchObject({ success: false, error: 'invalid_token', code: 'invalid_token' });
  // RFC 9457 phase 0: a problem, with the legacy members (docs/api/README.md).
  expect(problemViolations(401, res.headers, JSON.parse(text))).toEqual([]);
  for (const s of SECRETS) expect(text).not.toContain(s);
  expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
  return text;
}

beforeAll(async () => {
  key = await generateTestKey('kc-key-1');
  attackerKey = await generateTestKey('kc-key-1'); // same kid, different key
});

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  __resetJwksCacheForTests();
  vi.stubGlobal('fetch', vi.fn(jwksFetchStub(() => jwksBody(key)).fn));
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('authMiddleware — happy path', () => {
  it('accepts a correctly signed token and exposes its claims', async () => {
    const res = await call(`Bearer ${await signJwt(key)}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sub: 'user-123' });
    expect(warn).not.toHaveBeenCalled();
  });

  // RFC 9110 §11.1: auth schemes are case-insensitive; a double space stays rejected (below).
  it.each(['Bearer ', 'bearer ', 'BEARER ', 'bEaReR '])('accepts the scheme spelled %j', async (prefix) => {
    const res = await call(`${prefix}${await signJwt(key)}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sub: 'user-123' });
  });

  it('a lower-case scheme with a bad token is an invalid_token, not a missing header', async () => {
    await expectGenericRejection(await call('bearer not.a.jwt'));
  });

  it('accepts an array audience that contains a valid one', async () => {
    const token = await signJwt(key, validClaims({ aud: ['account', 'japan-trip-frontend'] }));
    expect((await call(`Bearer ${token}`)).status).toBe(200);
  });
});

describe('authMiddleware — generic invalid_token (SEC-06)', () => {
  const now = () => Math.floor(Date.now() / 1000);

  const cases: Array<[string, () => Promise<string>, RegExp]> = [
    ['wrong issuer', () => signJwt(key, validClaims({ iss: 'https://evil.example.com/realms/x' })), /issuer mismatch/],
    ['issuer of another realm on same host', () => signJwt(key, validClaims({ iss: `${TEST_ENV.KEYCLOAK_URL}/realms/master` })), /issuer mismatch/],
    ['missing issuer', () => signJwt(key, validClaims({ iss: undefined })), /issuer mismatch/],
    ['wrong audience', () => signJwt(key, validClaims({ aud: 'account' })), /audience/],
    ['missing audience', () => signJwt(key, validClaims({ aud: undefined })), /audience/],
    ['expired', () => signJwt(key, validClaims({ exp: now() - 1 })), /expired/],
    ['missing exp', () => signJwt(key, validClaims({ exp: undefined })), /expired/],
    ['not yet valid (nbf)', () => signJwt(key, validClaims({ nbf: now() + 600 })), /nbf/],
    ['missing sub', () => signJwt(key, validClaims({ sub: '' })), /sub/],
    ['alg none', async () => {
      const h = b64url(JSON.stringify({ alg: 'none', kid: 'kc-key-1' }));
      return `${h}.${b64url(JSON.stringify(validClaims()))}.`;
    }, /algorithm/],
    ['alg HS256 (key confusion)', () => signJwt(key, validClaims(), { alg: 'HS256' }), /algorithm/],
    ['unknown critical header (RFC 7515 4.1.11)', () => signJwt(key, validClaims(), { crit: ['exp'], exp: 1 }), /critical/],
    ['missing kid', () => signJwt(key, validClaims(), { kid: undefined }), /kid/],
    ['unknown kid', () => signJwt(key, validClaims(), { kid: 'nope' }), /signing key not found/],
    ['forged signature with same kid', () => signJwt(attackerKey), /signature/],
    ['tampered payload (sub swapped after signing)', async () => {
      const [h, , s] = (await signJwt(key)).split('.');
      return `${h}.${b64url(JSON.stringify(validClaims({ sub: 'admin' })))}.${s}`;
    }, /signature/],
    ['two segments', async () => 'aaa.bbb', /Malformed/],
    ['four segments', async () => 'a.b.c.d', /Malformed/],
    ['empty-ish token (single space)', async () => ' x', /Malformed/],
    ['non-base64 header', async () => '!!!.@@@.###', /header/],
    ['header is not JSON', async () => `${b64url('not json')}.${b64url('{}')}.x`, /header/],
    ['payload is not JSON', async () => `${b64url(JSON.stringify({ alg: 'RS256', kid: 'kc-key-1' }))}.${b64url('nope')}.x`, /payload/],
  ];

  it.each(cases)('%s → generic body, detail logged', async (_label, makeToken, logPattern) => {
    const res = await call(`Bearer ${await makeToken()}`);
    await expectGenericRejection(res);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(logPattern);
  });

  it('logs the expected issuer server-side (so operators can debug) but never returns it', async () => {
    const res = await call(`Bearer ${await signJwt(key, validClaims({ iss: 'https://evil/realms/x' }))}`);
    await expectGenericRejection(res);
    expect(String(warn.mock.calls[0]?.[0])).toContain(TEST_ISSUER);
  });

  it('Keycloak JWKS outage → generic body, Keycloak URL only in logs', async () => {
    vi.stubGlobal('fetch', vi.fn(jwksFetchStub(() => ({}), false).fn));
    const res = await call(`Bearer ${await signJwt(key)}`);
    await expectGenericRejection(res);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/503/);
  });

  it('JWKS fetch is bounded by a timeout signal (a silent Keycloak cannot stall the API)', async () => {
    const seen: Array<AbortSignal | null | undefined> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init?.signal);
      return jwksFetchStub(() => jwksBody(key)).fn(_url);
    }));
    expect((await call(`Bearer ${await signJwt(key)}`)).status).toBe(200);
    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });

  it('JWKS with no usable keys → generic body', async () => {
    vi.stubGlobal('fetch', vi.fn(jwksFetchStub(() => ({ keys: [] })).fn));
    await expectGenericRejection(await call(`Bearer ${await signJwt(key)}`));
  });

  it('JWKS fetch throwing (network error) → generic body, not a 500', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed: getaddrinfo ENOTFOUND keycloak.internal'); }));
    const body = await expectGenericRejection(await call(`Bearer ${await signJwt(key)}`));
    expect(body).not.toContain('keycloak.internal');
    expect(String(warn.mock.calls[0]?.[0])).toContain('keycloak.internal');
  });

  it('giant (1 MB) token is rejected generically without echoing it', async () => {
    const huge = 'A'.repeat(1_000_000);
    const res = await call(`Bearer ${huge}.${huge}.${huge}`);
    await expectGenericRejection(res);
  });

  it('giant attacker-controlled issuer is truncated in the log line', async () => {
    const iss = 'x'.repeat(50_000);
    await expectGenericRejection(await call(`Bearer ${await signJwt(key, validClaims({ iss }))}`));
    const line = String(warn.mock.calls[0]?.[0]);
    // Reason clipped to 300 chars, inside a JSON log object (request id, ts…).
    expect(line.length).toBeLessThan(700);
    expect(line).not.toContain('x'.repeat(400));
  });

  it('newlines in attacker claims cannot forge extra log lines', async () => {
    const iss = 'evil\n[auth] JWT accepted: admin\r\nfake';
    await expectGenericRejection(await call(`Bearer ${await signJwt(key, validClaims({ iss }))}`));
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).not.toMatch(/[\r\n]/);
  });

  it('HTML/script in claims is not reflected', async () => {
    const res = await call(`Bearer ${await signJwt(key, validClaims({ aud: '<script>alert(1)</script>' }))}`);
    expect(await expectGenericRejection(res)).not.toContain('<script>');
  });
});

describe('authMiddleware — exp boundary and payload shape (IAM-B05)', () => {
  afterEach(() => vi.useRealTimers());

  it('exp == now is expired (RFC 7519 4.1.4: now < exp), exp == now + 1 is still valid', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-16T10:00:00.000Z'));
    const now = Math.floor(Date.now() / 1000);
    await expectGenericRejection(await call(`Bearer ${await signJwt(key, validClaims({ iat: now - 60, exp: now }))}`));
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain('expired');
    expect((await call(`Bearer ${await signJwt(key, validClaims({ iat: now - 60, exp: now + 1 }))}`)).status).toBe(200);
  });

  it('still expired a millisecond into the exp second, and valid a millisecond before it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const exp = Math.floor(Date.parse('2026-10-16T10:00:00.000Z') / 1000);
    const token = await signJwt(key, validClaims({ iat: exp - 60, exp }));
    vi.setSystemTime(exp * 1000 - 1);
    expect((await call(`Bearer ${token}`)).status).toBe(200);
    vi.setSystemTime(exp * 1000);
    await expectGenericRejection(await call(`Bearer ${token}`));
  });

  it.each([
    ['null', null],
    ['a number', 42],
    ['a string', 'claims'],
    ['an array', [1, 2]],
    ['true', true],
  ])('a correctly signed payload that is %s is rejected as unparseable, not as a crash', async (_n, payload) => {
    const token = await signJwt(key, payload as unknown as Record<string, unknown>);
    await expectGenericRejection(await call(`Bearer ${token}`));
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain('Failed to parse JWT payload');
  });
});

describe('authMiddleware — missing/odd Authorization headers', () => {
  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['scheme glued to the token', 'Bearerabc'],
    ['Basic scheme', 'Basic dXNlcjpwYXNz'],
    ['scheme only', 'Bearer'],
  ])('%s → 401 without verification', async (_l, header) => {
    const res = await call(header);
    expect(res.status).toBe(401);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ success: false, error: 'Missing or invalid Authorization header', code: 'missing_token' });
    expect(problemViolations(401, res.headers, body)).toEqual([]);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
    // RFC 9110 §11.6.1 / RFC 6750 §3.1: challenge without an error code.
    expect(res.headers.get('www-authenticate')).toBe('Bearer');
  });

  it('"Bearer " + whitespace is trimmed by the platform and treated as missing', async () => {
    const res = await call('Bearer    ');
    expect(res.status).toBe(401);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('"Bearer  <token>" (double space) is rejected, not silently accepted', async () => {
    await expectGenericRejection(await call(`Bearer  ${await signJwt(key)}`));
  });
});

describe('formatJwtRejection', () => {
  it('handles non-Error throwables', () => {
    expect(formatJwtRejection('boom')).toBe('[auth] JWT rejected: "JWT verification failed"');
    expect(formatJwtRejection(undefined)).toContain('JWT verification failed');
  });
});
