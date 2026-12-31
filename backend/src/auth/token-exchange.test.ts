// Ficha 05: the agent's token exchange (RFC 8693) against a fake Keycloak token endpoint on a local port.
// @vitest-environment node
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  __resetTokenExchangeForTests,
  __setTokenExchangeTimeoutForTests,
  ACCESS_TOKEN_TYPE,
  exchangeForAgent,
  MAX_DELEGATED_TTL_S,
  TOKEN_EXCHANGE_GRANT,
  tokenExchangeConfig,
  tokenExchangeCounters,
  TokenExchangeError,
} from './token-exchange';
import { __setLogSinkForTests, setMinLogLevel } from '../observability/logger';

const SUBJECT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQ.SUBJECT-SIGNATURE-must-never-be-logged';
const SECRET = 'agent-runtime-secret-never-logged-0123456789';
const SUB = 'user-1';

interface Seen {
  auth: string | undefined;
  form: URLSearchParams;
  path: string;
}
let server: Server;
let base = '';
let seen: Seen[] = [];
let answer: (req: IncomingMessage, res: ServerResponse) => void = () => {};

function b64(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}
function jwt(claims: Record<string, unknown>): string {
  return `${b64({ alg: 'RS256', typ: 'JWT', kid: 'k1' })}.${b64(claims)}.EXCHANGED-SIGNATURE-never-logged`;
}
const now = () => Math.floor(Date.now() / 1000);
function claims(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    iss: `${base}/realms/japan-trip`,
    sub: SUB,
    azp: 'tplan-agent-runtime',
    aud: 'japan-trip-api',
    scope: 'tplan:read',
    iat: now(),
    exp: now() + 300,
    typ: 'Bearer',
    ...over,
  };
}
function reply(status: number, body: unknown) {
  answer = (_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
}
function token(over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  reply(200, { access_token: jwt(claims(over)), token_type: 'Bearer', issued_token_type: ACCESS_TOKEN_TYPE, expires_in: 300, ...extra });
}

function env(over: Record<string, string> = {}) {
  return {
    KEYCLOAK_URL: base,
    KEYCLOAK_REALM: 'japan-trip',
    AGENT_TOKEN_EXCHANGE_CLIENT_SECRET: SECRET,
    ...over,
  };
}
const OPTS = { minRemainingMs: 130_000 };

let logs: string[] = [];
let restoreSink: () => void;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, form: new URLSearchParams(body), path: req.url ?? '' });
      answer(req, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  seen = [];
  logs = [];
  __resetTokenExchangeForTests();
  setMinLogLevel('debug');
  restoreSink = __setLogSinkForTests((_l, line) => logs.push(line));
});
afterEach(() => {
  restoreSink();
  setMinLogLevel(process.env.TEST_LOG_LEVEL ?? 'warn');
  __setTokenExchangeTimeoutForTests(undefined);
});

async function failure(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(TokenExchangeError);
  return (err as TokenExchangeError).kind;
}

function nothingSecretLogged() {
  const all = logs.join('\n');
  expect(all).not.toContain('SUBJECT-SIGNATURE');
  expect(all).not.toContain('EXCHANGED-SIGNATURE');
  expect(all).not.toContain(SECRET);
}

describe('tokenExchangeConfig', () => {
  it('is null without a secret, a Keycloak URL or a realm', () => {
    expect(tokenExchangeConfig({ KEYCLOAK_URL: 'http://kc', KEYCLOAK_REALM: 'r' })).toBeNull();
    expect(tokenExchangeConfig({ KEYCLOAK_URL: '', KEYCLOAK_REALM: 'r', AGENT_TOKEN_EXCHANGE_CLIENT_SECRET: 's' })).toBeNull();
    expect(tokenExchangeConfig({ KEYCLOAK_URL: 'http://kc', KEYCLOAK_REALM: '', AGENT_TOKEN_EXCHANGE_CLIENT_SECRET: 's' })).toBeNull();
  });

  it('uses the internal admin URL for the token endpoint and the public issuer for iss', () => {
    const cfg = tokenExchangeConfig({
      KEYCLOAK_URL: 'https://box.example/auth',
      KEYCLOAK_ADMIN_URL: 'http://keycloak:8080/auth/',
      KEYCLOAK_REALM: 'japan-trip',
      AGENT_TOKEN_EXCHANGE_CLIENT_SECRET: 's',
    })!;
    expect(cfg.tokenUrl).toBe('http://keycloak:8080/auth/realms/japan-trip/protocol/openid-connect/token');
    expect(cfg.issuer).toBe('https://box.example/auth/realms/japan-trip');
    expect(cfg).toMatchObject({ clientId: 'tplan-agent-runtime', audience: 'japan-trip-api', scopes: ['tplan:read'] });
  });
});

describe('exchangeForAgent', () => {
  it('sends an RFC 8693 request with client_secret_basic and returns the narrower grant', async () => {
    token();
    const grant = await exchangeForAgent(env(), SUBJECT, SUB, OPTS);
    expect(grant.sub).toBe(SUB);
    expect([...grant.scopes]).toEqual(['tplan:read']);
    expect(grant.audience).toEqual(['japan-trip-api']);
    expect(seen).toHaveLength(1);
    const [req] = seen;
    expect(req!.path).toBe('/realms/japan-trip/protocol/openid-connect/token');
    expect(req!.auth).toBe(`Basic ${Buffer.from(`tplan-agent-runtime:${SECRET}`).toString('base64')}`);
    expect(Object.fromEntries(req!.form)).toEqual({
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: SUBJECT,
      subject_token_type: ACCESS_TOKEN_TYPE,
      requested_token_type: ACCESS_TOKEN_TYPE,
      audience: 'japan-trip-api',
      scope: 'tplan:read',
    });
    expect(req!.form.has('client_secret')).toBe(false);
    nothingSecretLogged();
  });

  it('reuses the token for the same subject token while it outlives the margin, and exchanges again after', async () => {
    token();
    await exchangeForAgent(env(), SUBJECT, SUB, OPTS);
    await exchangeForAgent(env(), SUBJECT, SUB, OPTS);
    expect(seen).toHaveLength(1);
    expect(tokenExchangeCounters()).toMatchObject({ exchanged: 1, cacheHits: 1 });
    // 300 s left is not enough for a margin of 400 s: a new exchange.
    await exchangeForAgent(env(), SUBJECT, SUB, { minRemainingMs: 400_000 });
    expect(seen).toHaveLength(2);
    // Another subject token never reads the first one's entry.
    await exchangeForAgent(env(), `${SUBJECT}-other`, SUB, OPTS);
    expect(seen).toHaveLength(3);
  });

  it('never hands a token cached for one audience or scope to a request for another (the cache key carries both)', async () => {
    token();
    await exchangeForAgent(env(), SUBJECT, SUB, OPTS);
    // Same subject token, more scopes asked: the narrower token cached first is not reused.
    token({ scope: 'tplan:read tplan:write' });
    const wider = await exchangeForAgent(env({ AGENT_TOKEN_EXCHANGE_SCOPE: 'tplan:read tplan:write' }), SUBJECT, SUB, OPTS);
    expect(seen).toHaveLength(2);
    expect(wider.scopes.has('tplan:write')).toBe(true);
    // Same subject token, another audience: a new exchange, and the answer names that audience.
    token({ aud: ['other-api'] });
    const other = await exchangeForAgent(env({ AGENT_TOKEN_EXCHANGE_AUDIENCE: 'other-api' }), SUBJECT, SUB, OPTS);
    expect(seen).toHaveLength(3);
    expect(other.audience).toEqual(['other-api']);
    expect(seen[2]!.form.get('audience')).toBe('other-api');
    // And the first entry is still the first one's.
    await exchangeForAgent(env(), SUBJECT, SUB, OPTS);
    expect(seen).toHaveLength(3);
  });

  it('is not_configured without a secret, and asks nothing', async () => {
    token();
    expect(await failure(exchangeForAgent(env({ AGENT_TOKEN_EXCHANGE_CLIENT_SECRET: '' }), SUBJECT, SUB, OPTS))).toBe('not_configured');
    expect(seen).toHaveLength(0);
  });

  it('a 4xx is refused, logging only the OAuth error word', async () => {
    reply(400, { error: 'invalid_request', error_description: `subject ${SUBJECT} not allowed` });
    expect(await failure(exchangeForAgent(env(), SUBJECT, SUB, OPTS))).toBe('refused');
    expect(logs.join('\n')).toContain('invalid_request');
    expect(logs.join('\n')).not.toContain('not allowed');
    nothingSecretLogged();
  });

  it('a 5xx, a closed port or a timeout is unavailable', async () => {
    reply(503, 'down');
    expect(await failure(exchangeForAgent(env(), SUBJECT, SUB, OPTS))).toBe('unavailable');
    expect(await failure(exchangeForAgent(env({ KEYCLOAK_URL: 'http://127.0.0.1:1' }), SUBJECT, SUB, OPTS))).toBe('unavailable');
    answer = () => {}; // never answers
    __setTokenExchangeTimeoutForTests(50);
    expect(await failure(exchangeForAgent(env(), SUBJECT, SUB, OPTS))).toBe('unavailable');
  });

  it('a body without a usable token is bad_response', async () => {
    reply(200, 'not json');
    expect(await failure(exchangeForAgent(env(), SUBJECT, SUB, OPTS))).toBe('bad_response');
    reply(200, { token_type: 'Bearer' });
    expect(await failure(exchangeForAgent(env(), SUBJECT, SUB, OPTS))).toBe('bad_response');
    token({}, { token_type: 'N_A' });
    expect(await failure(exchangeForAgent(env(), SUBJECT, SUB, OPTS))).toBe('bad_response');
    token({}, { issued_token_type: 'urn:ietf:params:oauth:token-type:refresh_token' });
    expect(await failure(exchangeForAgent(env(), SUBJECT, SUB, OPTS))).toBe('bad_response');
    reply(200, { access_token: 'opaque-token', token_type: 'Bearer' });
    expect(await failure(exchangeForAgent(env(), SUBJECT, SUB, OPTS))).toBe('bad_response');
  });

  it.each([
    ['a wider tplan scope', { scope: 'tplan:read tplan:write' }],
    ['the account scope', { scope: 'tplan:read tplan:account' }],
    ['no tplan:read', { scope: 'openid profile' }],
    ['another person', { sub: 'user-2' }],
    ['another client', { azp: 'japan-trip-frontend' }],
    ['another audience', { aud: ['japan-trip-frontend'] }],
    ['another issuer', { iss: 'https://evil.example/realms/japan-trip' }],
    ['a lifetime over the cap', { exp: now() + MAX_DELEGATED_TTL_S + 60 }],
  ])('refuses a token with %s as too_broad (fail closed, nothing cached)', async (_name, over) => {
    token(over);
    expect(await failure(exchangeForAgent(env(), SUBJECT, SUB, OPTS))).toBe('too_broad');
    token();
    await exchangeForAgent(env(), SUBJECT, SUB, OPTS);
    expect(seen).toHaveLength(2);
  });

  it('tolerates non-tplan scopes Keycloak adds (profile, email) and an audience list', async () => {
    token({ scope: 'profile tplan:read email', aud: ['japan-trip-api', 'account'] });
    const grant = await exchangeForAgent(env(), SUBJECT, SUB, OPTS);
    expect(grant.scopes.has('tplan:read')).toBe(true);
  });

  it('an expired answer is bad_response', async () => {
    token({ iat: now() - 400, exp: now() - 100 });
    expect(await failure(exchangeForAgent(env(), SUBJECT, SUB, OPTS))).toBe('bad_response');
    expect(tokenExchangeCounters().failures.bad_response).toBe(1);
  });
});
