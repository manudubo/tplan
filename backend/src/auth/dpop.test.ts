// Ficha 04: DPoP proofs (RFC 9449) checked and only logged. Real ES256 keys from Web Crypto, no library.
import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetDpopForTests,
  dpopCounters,
  dpopMode,
  DpopReplayStore,
  IAT_WINDOW_S,
  jwkThumbprint,
  normaliseHtu,
  publicRequestUrl,
  verifyDpopProof,
  type DpopCheck,
} from './dpop';
import { bytesToBase64url, sha256Base64url } from './b64url';
import { authMiddleware } from '../middleware/auth';
import { __resetJwksCacheForTests } from './keycloak';
import { TEST_ENV, generateTestKey, jwksBody, jwksFetchStub, signJwt, validClaims, type TestKey } from './jwt-test-fixtures';
import { __setLogSinkForTests, setMinLogLevel } from '../observability/logger';
import type { ContextVariables, Env } from '../types';

interface Pair {
  priv: CryptoKey;
  jwk: { kty: string; crv: string; x: string; y: string };
}
async function newPair(): Promise<Pair> {
  const kp = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const { kty, crv, x, y } = (await crypto.subtle.exportKey('jwk', kp.publicKey)) as Required<JsonWebKey>;
  return { priv: kp.privateKey, jwk: { kty, crv, x, y } };
}
const enc = (o: unknown) => bytesToBase64url(new TextEncoder().encode(JSON.stringify(o)));

const URL_ = 'https://box.example/api/trips/12';
const TOKEN = 'header.payload.access-token-signature';
const NOW = 1_800_000_000_000;

async function proof(
  pair: Pair,
  over: Record<string, unknown> = {},
  head: Record<string, unknown> = {},
  signWith: Pair = pair,
): Promise<string> {
  const h = enc({ typ: 'dpop+jwt', alg: 'ES256', jwk: pair.jwk, ...head });
  const p = enc({ jti: crypto.randomUUID(), htm: 'GET', htu: URL_, iat: Math.floor(NOW / 1000), ath: await sha256Base64url(TOKEN), ...over });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signWith.priv, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${bytesToBase64url(new Uint8Array(sig))}`;
}

const check = (p: string | undefined, over: Partial<DpopCheck> = {}, store = new DpopReplayStore()) =>
  verifyDpopProof({ proof: p, method: 'GET', url: URL_, accessToken: TOKEN, nowMs: NOW, ...over }, store).then((r) => r.outcome);

let alice: Pair;
let mallory: Pair;
beforeAll(async () => {
  alice = await newPair();
  mallory = await newPair();
});

describe('verifyDpopProof', () => {
  it('accepts a valid ES256 proof and returns the key thumbprint', async () => {
    const r = await verifyDpopProof({ proof: await proof(alice), method: 'get', url: URL_, accessToken: TOKEN, nowMs: NOW }, new DpopReplayStore());
    expect(r.outcome).toBe('valid');
    expect(r.jkt).toBe(await jwkThumbprint(alice.jwk as never));
  });

  it('rejects a wrong signature: signed by another key than the one in the header', async () => {
    expect(await check(await proof(alice, {}, {}, mallory))).toBe('bad_signature');
    const good = await proof(alice);
    const tampered = good.split('.');
    tampered[1] = enc({ jti: 'x', htm: 'POST', htu: URL_, iat: NOW / 1000, ath: await sha256Base64url(TOKEN) });
    expect(await check(tampered.join('.'))).toBe('bad_signature');
  });

  it('rejects a wrong htm', async () => {
    expect(await check(await proof(alice, { htm: 'POST' }))).toBe('htm_mismatch');
    expect(await check(await proof(alice), { method: 'DELETE' })).toBe('htm_mismatch');
  });

  it('rejects a wrong htu (host, scheme or path) and ignores query and fragment', async () => {
    expect(await check(await proof(alice, { htu: 'https://evil.example/api/trips/12' }))).toBe('htu_mismatch');
    expect(await check(await proof(alice, { htu: 'http://box.example/api/trips/12' }))).toBe('htu_mismatch');
    expect(await check(await proof(alice, { htu: 'https://box.example/api/trips/13' }))).toBe('htu_mismatch');
    expect(await check(await proof(alice, { htu: 'not a url' }))).toBe('htu_mismatch');
    expect(await check(await proof(alice, { htu: 'https://BOX.example:443/api/trips/12?x=1#f' }))).toBe('valid');
  });

  it('rejects a replayed jti from the same key, inside the window', async () => {
    const store = new DpopReplayStore();
    const p = await proof(alice, { jti: 'once' });
    expect(await check(p, {}, store)).toBe('valid');
    expect(await check(p, {}, store)).toBe('replay');
    // The same jti from another key is another proof.
    expect(await check(await proof(mallory, { jti: 'once' }), {}, store)).toBe('valid');
  });

  it('rejects a stale or future iat beyond the window, and accepts its edge', async () => {
    const s = Math.floor(NOW / 1000);
    expect(await check(await proof(alice, { iat: s - IAT_WINDOW_S - 1 }))).toBe('stale_iat');
    expect(await check(await proof(alice, { iat: s + IAT_WINDOW_S + 1 }))).toBe('stale_iat');
    expect(await check(await proof(alice, { iat: String(s) }))).toBe('stale_iat');
    expect(await check(await proof(alice, { iat: s - IAT_WINDOW_S }))).toBe('valid');
  });

  it('rejects an ath that is not the hash of this access token', async () => {
    expect(await check(await proof(alice, { ath: await sha256Base64url('another.token.value') }))).toBe('ath_mismatch');
    expect(await check(await proof(alice, { ath: undefined }))).toBe('ath_mismatch');
  });

  it('binds to cnf.jkt when the token carries one', async () => {
    const p = await proof(alice);
    expect(await check(p, { boundJkt: await jwkThumbprint(alice.jwk as never) })).toBe('valid');
    expect(await check(await proof(alice), { boundJkt: await jwkThumbprint(mallory.jwk as never) })).toBe('jkt_mismatch');
  });

  it('names every malformed shape and never accepts another algorithm or a private key', async () => {
    expect(await check(undefined)).toBe('missing');
    expect(await check('')).toBe('missing');
    expect(await check(`${await proof(alice)}, ${await proof(alice)}`)).toBe('multiple');
    expect(await check('a.b')).toBe('malformed');
    expect(await check('x'.repeat(5000))).toBe('malformed');
    expect(await check(await proof(alice, {}, { typ: 'JWT' }))).toBe('bad_header');
    expect(await check(await proof(alice, {}, { alg: 'none' }))).toBe('bad_alg');
    expect(await check(await proof(alice, {}, { alg: 'RS256' }))).toBe('bad_alg');
    expect(await check(await proof(alice, {}, { alg: 'HS256' }))).toBe('bad_alg');
    expect(await check(await proof(alice, {}, { jwk: { ...alice.jwk, d: 'secret' } }))).toBe('bad_jwk');
    expect(await check(await proof(alice, {}, { jwk: { ...alice.jwk, crv: 'P-384' } }))).toBe('bad_jwk');
    expect(await check(await proof(alice, { jti: '' }))).toBe('no_jti');
    expect(await check(await proof(alice, { jti: 'j'.repeat(300) }))).toBe('no_jti');
  });
});

describe('publicRequestUrl: the htu behind the proxy', () => {
  const h = (m: Record<string, string>) => ({ get: (n: string) => m[n.toLowerCase()] });
  const internal = 'http://backend:8787/api/trips/12?include=days';

  it('without trusted proxies the forwarding headers are never read (a client could send them)', () => {
    expect(publicRequestUrl(internal, h({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.example' }), {})).toBe(
      'http://backend:8787/api/trips/12',
    );
  });

  it('with TRUSTED_PROXY_HOPS the right-most X-Forwarded-Proto and X-Forwarded-Host rebuild the public URL', () => {
    const env = { TRUSTED_PROXY_HOPS: '2' };
    expect(publicRequestUrl(internal, h({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'box.example' }), env)).toBe(
      'https://box.example/api/trips/12',
    );
    expect(publicRequestUrl(internal, h({ 'x-forwarded-proto': 'http, https', 'x-forwarded-host': 'evil.example, box.example' }), env)).toBe(
      'https://box.example/api/trips/12',
    );
    // A malformed host or a scheme that is not http(s) falls back to the request's own URL.
    expect(publicRequestUrl(internal, h({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'box.example/evil' }), env)).toBe(
      'http://backend:8787/api/trips/12',
    );
    expect(publicRequestUrl(internal, h({ 'x-forwarded-proto': 'gopher', 'x-forwarded-host': 'box.example' }), env)).toBe(
      'http://backend:8787/api/trips/12',
    );
  });

  it('DPOP_PUBLIC_ORIGIN wins over every header', () => {
    expect(
      publicRequestUrl(internal, h({ 'x-forwarded-proto': 'http', 'x-forwarded-host': 'evil.example' }), {
        DPOP_PUBLIC_ORIGIN: 'https://box.example/',
        TRUSTED_PROXY_HOPS: '2',
      }),
    ).toBe('https://box.example/api/trips/12');
  });

  it('a proof signed for the public URL is valid against the rebuilt one', async () => {
    const url = publicRequestUrl(internal, h({ 'x-forwarded-proto': 'https', 'x-forwarded-host': 'box.example' }), { TRUSTED_PROXY_HOPS: '1' });
    expect(await check(await proof(alice), { url })).toBe('valid');
    expect(normaliseHtu(url)).toBe(URL_);
  });
});

describe('DpopReplayStore', () => {
  it('keeps at most `max` entries: expired ones go first, then the oldest, counted as evicted', () => {
    const s = new DpopReplayStore(2);
    expect(s.firstUse('a', 100, 0)).toBe(true);
    expect(s.firstUse('b', 1000, 0)).toBe(true);
    expect(s.firstUse('c', 1000, 200)).toBe(true); // a expired: dropped, no eviction
    expect(s.evicted).toBe(0);
    expect(s.firstUse('d', 1000, 300)).toBe(true); // full of live ones: b goes
    expect(s.evicted).toBe(1);
    expect(s.size).toBe(2);
    expect(s.firstUse('c', 1000, 300)).toBe(false);
    expect(s.firstUse('c', 1000, 1000)).toBe(true); // its time is over
  });
});

describe('dpopMode', () => {
  it('is log only for "log"', () => {
    expect(dpopMode(undefined)).toBe('off');
    for (const v of ['', 'off', 'on', 'true', 'enforce']) expect(dpopMode({ DPOP_MODE: v })).toBe('off');
    expect(dpopMode({ DPOP_MODE: ' LOG ' })).toBe('log');
  });
});

describe('authMiddleware with DPOP_MODE=log', () => {
  const app = new Hono<{ Bindings: Env; Variables: ContextVariables }>();
  app.use('*', authMiddleware);
  app.get('/api/trips/12', (c) => c.json({ sub: c.get('user').sub }));
  let key: TestKey;
  let token: string;
  let lines: string[] = [];
  let restore: () => void = () => {};

  beforeAll(async () => {
    key = await generateTestKey('kc-key-1');
  });
  beforeEach(async () => {
    __resetJwksCacheForTests();
    __resetDpopForTests();
    vi.stubGlobal('fetch', vi.fn(jwksFetchStub(() => jwksBody(key)).fn));
    token = await signJwt(key, validClaims());
    lines = [];
    setMinLogLevel('debug');
    restore = __setLogSinkForTests((_l, line) => lines.push(line));
  });
  afterEach(() => {
    restore();
    setMinLogLevel(process.env.TEST_LOG_LEVEL ?? 'warn');
    vi.unstubAllGlobals();
  });

  async function signedFor(t: string): Promise<string> {
    const h = enc({ typ: 'dpop+jwt', alg: 'ES256', jwk: alice.jwk });
    const p = enc({ jti: crypto.randomUUID(), htm: 'GET', htu: URL_, iat: Math.floor(Date.now() / 1000), ath: await sha256Base64url(t) });
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, alice.priv, new TextEncoder().encode(`${h}.${p}`));
    return `${h}.${p}.${bytesToBase64url(new Uint8Array(sig))}`;
  }
  const env = (over: Partial<Env> = {}): Env => ({ ...TEST_ENV, DPOP_MODE: 'log', TRUSTED_PROXY_HOPS: '2', ...over });
  const get = (headers: Record<string, string>, e: Env) =>
    app.request('/api/trips/12', { headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'box.example', ...headers } }, e);

  it('counts a valid proof and a missing one, and answers 200 either way', async () => {
    expect((await get({ DPoP: await signedFor(token) }, env())).status).toBe(200);
    expect((await get({}, env())).status).toBe(200);
    expect(dpopCounters().total).toMatchObject({ valid: 1, missing: 1 });
    const all = lines.join('\n');
    expect(all).toContain('"outcome":"missing"');
    expect(all).toContain('"route":"/api/trips"');
    expect(all).not.toContain(token);
  });

  it('a bad proof is logged, never refused, and the log holds no proof or token', async () => {
    const bad = await signedFor('some.other.token');
    expect((await get({ DPoP: bad }, env())).status).toBe(200);
    expect(dpopCounters().total.ath_mismatch).toBe(1);
    const all = lines.join('\n');
    expect(all).toContain('"outcome":"ath_mismatch"');
    expect(all).not.toContain(bad.split('.')[2]!);
    expect(all).not.toContain(token.split('.')[2]!);
  });

  it('off (the default) checks nothing', async () => {
    await get({ DPoP: 'garbage' }, env({ DPOP_MODE: undefined }));
    expect(dpopCounters().total.malformed).toBe(0);
    expect(lines.join('\n')).not.toContain('auth.dpop');
  });

  it('an invalid access token is still the 401 it was, before any proof is looked at', async () => {
    const res = await app.request('/api/trips/12', { headers: { Authorization: 'Bearer nope', DPoP: 'x' } }, env());
    expect(res.status).toBe(401);
    expect(Object.values(dpopCounters().total).reduce((a, b) => a + b, 0)).toBe(0);
  });
});
