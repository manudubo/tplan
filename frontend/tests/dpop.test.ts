// @vitest-environment node
// Roadmap ficha 04: DPoP proofs signed in the browser (auth/dpop.ts), behind VITE_FEATURE_DPOP (off by default). The proof
// is checked here the way the backend checks it (backend/src/auth/dpop.ts): ES256 over the compact JWS, the public JWK in
// the header, htm, htu without query or fragment, iat in seconds, ath = SHA-256 of the access token.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDpopProof, dpopHeaderFor, dpopKey, DPOP_DB_NAME, forgetDpopKey, htuOf, type DpopKey, type DpopKeyStore } from '@/auth/dpop';
import { isDpopEnabled } from '@/modules/dpopFlag';
import { DPOP_DB_NAME as SIGN_OUT_DB_NAME, deleteOfflineDb } from '@/auth/clientState';
import { OPTIONAL_ENV } from '../build/optionalEnv';

const ROOT = resolve(__dirname, '../..');
const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8');
const b64 = (s: string) => Buffer.from(s, 'base64url');
const json = (s: string) => JSON.parse(b64(s).toString('utf8')) as Record<string, unknown>;

function memoryStore(): DpopKeyStore & { saved: DpopKey | undefined; puts: number } {
  const s = {
    saved: undefined as DpopKey | undefined,
    puts: 0,
    async get() {
      return s.saved;
    },
    async put(k: DpopKey) {
      s.puts += 1;
      s.saved = k;
    },
  };
  return s;
}

afterEach(() => {
  forgetDpopKey();
  vi.unstubAllGlobals();
});

describe('the build switch VITE_FEATURE_DPOP', () => {
  it('is off unless true, 1, on or yes', () => {
    expect(isDpopEnabled(undefined)).toBe(false);
    for (const v of ['', 'false', '0', 'off', 'log']) expect(isDpopEnabled(v)).toBe(false);
    for (const v of ['true', '1', 'on', ' YES ']) expect(isDpopEnabled(v)).toBe(true);
  });

  it('is declared like the other switches, at the end of each list, and on by default in the deploy', () => {
    // Round 5 appended more switches after it (VITE_FEATURE_MAP_CANVAS is now the last one).
    expect(OPTIONAL_ENV).toContain('VITE_FEATURE_DPOP');
    expect(read('deploy/selfhost/frontend/Dockerfile')).toMatch(/^ARG VITE_FEATURE_DPOP=$/m);
    expect(read('deploy/selfhost/frontend/Dockerfile')).toContain('VITE_FEATURE_DPOP=${VITE_FEATURE_DPOP}');
    expect(read('deploy/selfhost/docker-compose.frontend.yml')).toContain('VITE_FEATURE_DPOP: ${FEATURE_DPOP:-true}');
    expect(read('deploy/selfhost/.env.example')).toMatch(/^FEATURE_DPOP=true$/m);
    expect(read('docs/SELF-HOSTING.md')).toContain('FEATURE_DPOP');
  });
});

describe('createDpopProof', () => {
  it('signs an ES256 proof the backend can verify with the header key, and carries no private member', async () => {
    const key = await dpopKey(memoryStore());
    const token = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1In0.sig';
    const proof = await createDpopProof(key, 'post', 'https://box.example/api/trips/12/days?x=1#frag', token, () => 1_800_000_000_999, () => 'jti-1');
    const [h, p, s] = proof.split('.') as [string, string, string];
    const header = json(h);
    expect(header).toMatchObject({ typ: 'dpop+jwt', alg: 'ES256', jwk: { kty: 'EC', crv: 'P-256' } });
    expect(header.jwk).not.toHaveProperty('d');
    const claims = json(p);
    expect(claims).toEqual({
      htm: 'POST',
      htu: 'https://box.example/api/trips/12/days',
      iat: 1_800_000_000,
      jti: 'jti-1',
      ath: Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('base64url'),
    });
    const pub = await crypto.subtle.importKey('jwk', header.jwk as JsonWebKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    expect(b64(s).length).toBe(64);
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, b64(s), new TextEncoder().encode(`${h}.${p}`))).toBe(true);
  });

  it('a new jti on every proof', async () => {
    const key = await dpopKey(memoryStore());
    const a = json((await createDpopProof(key, 'GET', 'https://box.example/api/trips', 't')).split('.')[1]!);
    const b = json((await createDpopProof(key, 'GET', 'https://box.example/api/trips', 't')).split('.')[1]!);
    expect(a.jti).not.toBe(b.jti);
  });

  it('htu drops query and fragment and keeps scheme, host and path', () => {
    expect(htuOf('https://box.example:443/api/x?y=1#z')).toBe('https://box.example/api/x');
    expect(htuOf('http://localhost:8787/api/x')).toBe('http://localhost:8787/api/x');
  });
});

describe('dpopKey: one non-extractable key per browser', () => {
  it('makes the key once, stores it, and reads it back after a reload', async () => {
    const store = memoryStore();
    const first = await dpopKey(store);
    expect(store.puts).toBe(1);
    await expect(crypto.subtle.exportKey('jwk', first.privateKey)).rejects.toThrow();
    expect(first.privateKey.extractable).toBe(false);
    forgetDpopKey(); // a new document
    const again = await dpopKey(store);
    expect(again.jwk).toEqual(first.jwk);
    expect(store.puts).toBe(1);
  });

  it('a store that fails still gives a key, for this document only', async () => {
    const broken: DpopKeyStore = { get: () => Promise.reject(new Error('blocked')), put: () => Promise.reject(new Error('full')) };
    const key = await dpopKey(broken);
    expect(key.jwk.kty).toBe('EC');
  });
});

describe('dpopHeaderFor never gets in the way', () => {
  it('is null when the switch is off or there is no token', async () => {
    expect(await dpopHeaderFor('GET', 'https://box.example/api/trips', 'tok', false)).toBeNull();
    expect(await dpopHeaderFor('GET', 'https://box.example/api/trips', '', true)).toBeNull();
  });

  it('is null, not an error, without WebCrypto', async () => {
    vi.stubGlobal('crypto', {});
    expect(await dpopHeaderFor('GET', 'https://box.example/api/trips', 'tok', true)).toBeNull();
  });
});

describe('sign-out', () => {
  it('deletes the key database with the other per-account databases', () => {
    expect(SIGN_OUT_DB_NAME).toBe(DPOP_DB_NAME);
    const deleteDatabase = vi.fn();
    vi.stubGlobal('indexedDB', { deleteDatabase });
    deleteOfflineDb();
    expect(deleteDatabase).toHaveBeenCalledWith('tplan-dpop');
  });
});
