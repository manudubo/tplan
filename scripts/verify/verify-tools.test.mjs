// node --test scripts/verify/*.test.mjs (run by the test-scripts job of ci.yml).
// The node helpers of the local verification kit (docs/verification/README.md): only local targets, the tampered
// tokens and their probe, and the fuzzed copy of the OpenAPI document. No network beyond 127.0.0.1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertLocalUrl, isLocalUrl, serviceHosts } from './local-target.mjs';
import { FORGED_MODES, decode, forge, probe, publicKeyPemFor } from './tamper-token.mjs';
import { EXCLUDED, excluded, filterSpec } from './fuzz-spec.mjs';

const here = dirname(fileURLToPath(import.meta.url));

test('only loopback hosts and listed single-label service names are local', () => {
  for (const ok of ['http://localhost:8787', 'http://127.0.0.1:5173/tplan/', 'http://[::1]:8280/', 'https://LOCALHOST/']) {
    assert.equal(isLocalUrl(ok, []), true, ok);
  }
  for (const bad of [
    'https://manudubo.github.io/tplan/',
    'http://localhost.evil.example:8787',
    'http://127.0.0.1.nip.io/',
    'http://user:pw@localhost:8787',
    'http://localhost:8787@evil.example/',
    'ftp://localhost/',
    'http://box.tail1234.ts.net/api',
    'http://192.168.1.10:8787',
    'http://backend:8787',
    'http://local host/',
    '',
  ]) {
    assert.equal(isLocalUrl(bad, []), false, bad);
  }
  assert.equal(isLocalUrl('http://backend:8787/api', ['backend']), true);
  assert.deepEqual(serviceHosts('backend, Frontend,api.example.com,,-x'), ['backend', 'frontend']);
  assert.equal(isLocalUrl('http://api.example.com/', serviceHosts('api.example.com')), false);
  assert.throws(() => assertLocalUrl('https://example.com', '--api', []), /not a local target/);
});

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'realm-key-1';
const ISS = 'http://localhost:8280/realms/japan-trip';
const AUD = 'japan-trip-frontend';
const now = Math.floor(Date.now() / 1000);
const signRs256 = (payload, header = { alg: 'RS256', typ: 'JWT', kid: KID }) => {
  const input = `${b64(header)}.${b64(payload)}`;
  return `${input}.${sign('sha256', Buffer.from(input), privateKey).toString('base64url')}`;
};
const realToken = signRs256({ iss: ISS, aud: AUD, azp: AUD, typ: 'Bearer', sub: 'u1', exp: now + 300, iat: now });
const pem = publicKey.export({ type: 'spki', format: 'pem' });

/** A strict verifier like backend/src/auth/keycloak.ts (RS256 only, signature, exp, iss, aud) or a lax one (any alg). */
function server(strict) {
  return createServer((req, res) => {
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    let ok = false;
    try {
      const { header, payload, parts } = decode(token);
      const sigOk =
        header.alg === 'RS256' &&
        verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url'));
      ok = (strict ? sigOk : true) && payload.exp > Math.floor(Date.now() / 1000) && payload.iss === ISS && payload.aud === AUD;
    } catch {
      ok = false;
    }
    res.writeHead(ok ? 200 : 401).end();
  });
}

async function withServer(strict, fn) {
  const s = server(strict);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${s.address().port}`);
  } finally {
    await new Promise((r) => s.close(r));
  }
}

function forgedDir() {
  const dir = mkdtempSync(join(tmpdir(), 'tamper-'));
  for (const m of FORGED_MODES) writeFileSync(join(dir, `${m}.jwt`), forge(realToken, m, { publicKeyPem: pem }));
  return dir;
}

test('each forged mode changes exactly what it says', () => {
  const none = decode(forge(realToken, 'alg-none'));
  assert.equal(none.header.alg, 'none');
  assert.equal(none.parts[2], '');
  const kc = forge(realToken, 'key-confusion', { publicKeyPem: pem });
  const [h, p, s] = kc.split('.');
  assert.equal(decode(kc).header.alg, 'HS256');
  assert.equal(s, createHmac('sha256', pem).update(`${h}.${p}`).digest('base64url'));
  assert.equal(forge(realToken, 'stripped-signature'), `${realToken.split('.').slice(0, 2).join('.')}.`);
  assert.ok(decode(forge(realToken, 'expired')).payload.exp < now);
  assert.equal(decode(forge(realToken, 'wrong-audience')).payload.aud, 'not-this-api');
  assert.notEqual(decode(forge(realToken, 'wrong-issuer')).payload.iss, ISS);
  assert.throws(() => forge(realToken, 'key-confusion'), /public key/);
});

test('the JWKS key of the token kid becomes the PEM used for key confusion', () => {
  const jwk = { ...createPublicKey(pem).export({ format: 'jwk' }), kid: KID, use: 'sig' };
  assert.equal(publicKeyPemFor({ keys: [{ kty: 'EC', kid: KID }, jwk] }, realToken), pem);
  assert.throws(() => publicKeyPemFor({ keys: [] }, realToken), /kid/);
});

test('probe: a strict API refuses every tampered token and accepts the untouched one', async () => {
  const dir = forgedDir();
  writeFileSync(join(dir, 'wrong-issuer-signed.jwt'), signRs256({ iss: 'http://localhost:8280/realms/master', aud: AUD, typ: 'Bearer', sub: 'admin', exp: now + 300 }));
  const rows = await withServer(true, (api) => probe(api, realToken, dir));
  assert.equal(rows.length, 2 + FORGED_MODES.length + 1);
  assert.deepEqual(rows.filter((r) => !r.ok), []);
});

test('probe: an API that skips the signature check is reported, and a missing token fails', async () => {
  const dir = forgedDir();
  writeFileSync(join(dir, 'expired-signed.jwt'), 'null\n');
  const rows = await withServer(false, (api) => probe(api, realToken, dir));
  const failed = rows.filter((r) => !r.ok).map((r) => r.mode);
  assert.ok(failed.includes('alg-none'));
  assert.ok(failed.includes('stripped-signature'));
  assert.ok(failed.includes('expired-signed'));
  assert.equal(rows.find((r) => r.mode === 'expired-signed').got, null);
});

test('probe refuses a target that is not local', async () => {
  await assert.rejects(probe('https://example.com', realToken, forgedDir()), /not a local target/);
});

test('the fuzzed spec drops the account delete and the third-party proxies, and nothing else', () => {
  const spec = JSON.parse(readFileSync(join(here, '../../docs/api/openapi.json'), 'utf8'));
  const out = filterSpec(spec);
  assert.ok(out.paths['/api/users/me'].get, 'GET /api/users/me stays');
  assert.equal(out.paths['/api/users/me'].delete, undefined);
  for (const p of Object.keys(out.paths)) {
    assert.ok(!/^\/api\/(geocode|suggestions|city-feed|agent\/)/.test(p), p);
  }
  const count = (s) => Object.values(s.paths).reduce((n, item) => n + Object.keys(item).filter((k) => ['get', 'post', 'put', 'patch', 'delete'].includes(k)).length, 0);
  const removed = Object.entries(spec.paths).reduce((n, [p, item]) => n + Object.keys(item).filter((m) => excluded(m, p)).length, 0);
  assert.ok(removed >= EXCLUDED.length);
  assert.equal(count(out), count(spec) - removed);
  assert.ok(out.paths['/api/trips'].post, 'trip writes stay in');
});

test('local-token refuses a Keycloak that is not local before it starts a browser', async () => {
  const { spawnSync } = await import('node:child_process');
  const out = join(mkdtempSync(join(tmpdir(), 'tok-')), 'token');
  const env = { ...process.env, KEYCLOAK_URL: 'https://auth.example.org', E2E_TEST_USERNAME: 'e2e-test@local', E2E_TEST_PASSWORD: 'x' };
  const r = spawnSync(process.execPath, [join(here, 'local-token.mjs'), '--out', out], { env, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /KEYCLOAK_URL is not a local target/);
  assert.throws(() => readFileSync(out));
});
