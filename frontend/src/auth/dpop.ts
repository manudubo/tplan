/**
 * DPoP proofs for API calls (RFC 9449), roadmap ficha 04 (docs/design/roadmap/04-dpop.md). How the experiment is read:
 * docs/security/dpop-log-only.md.
 *
 * Opt-in build switch VITE_FEATURE_DPOP (modules/dpopFlag.ts): off by default, and then api/client.ts never loads this module.
 *
 * On, every authenticated call of api/client.ts carries a `DPoP` header: a JWS signed with an ECDSA P-256 key made once per
 * browser with WebCrypto, whose private half is NOT extractable (a script can ask the browser to sign while the tab lives,
 * but cannot copy the key out). The key pair is kept in IndexedDB (database `tplan-dpop`, deleted at sign-out by
 * auth/clientState.ts, so a new session gets a new key). Claims: htm, htu (no query, no fragment), iat, a random jti, and
 * ath = SHA-256 of the access token.
 *
 * The token itself is NOT bound to the key yet: keycloak-js 26.2.4 (the lockfile's) sends no proof to the token endpoint,
 * so Keycloak issues plain Bearer tokens. The backend only logs what it sees (DPOP_MODE=log); the Authorization header
 * keeps the Bearer scheme.
 *
 * Never in the way: no WebCrypto, no IndexedDB, a blocked or failing store, any error, and the call goes out without a
 * proof (that is the `missing` count of the experiment). A key that cannot be stored lives in memory for this document.
 */

import { isDpopEnabled } from '@/modules/dpopFlag';

export { isDpopEnabled };

/** Same string as the sign-out deletion list in auth/clientState.ts (tests/dpop.test.ts pins that the two match). */
export const DPOP_DB_NAME = 'tplan-dpop';
const STORE = 'keys';
const KEY_ID = 'v1';

export interface DpopKey {
  privateKey: CryptoKey;
  /** The public key as the proof's header carries it. */
  jwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
}

/** Where the key pair lives between page loads. */
export interface DpopKeyStore {
  get(): Promise<DpopKey | undefined>;
  put(key: DpopKey): Promise<void>;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'));
  });
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DPOP_DB_NAME, 1);
    open.onupgradeneeded = () => {
      if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE);
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error ?? new Error('IndexedDB open failed'));
    open.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
}

/** The IndexedDB store; CryptoKey objects are structured-cloneable, and a non-extractable one stays non-extractable. */
export function indexedDbKeyStore(): DpopKeyStore {
  return {
    async get() {
      const db = await openDb();
      try {
        const value = (await request(db.transaction(STORE, 'readonly').objectStore(STORE).get(KEY_ID))) as DpopKey | undefined;
        return value && value.privateKey instanceof CryptoKey && value.jwk?.kty === 'EC' ? value : undefined;
      } finally {
        db.close();
      }
    },
    async put(key) {
      const db = await openDb();
      try {
        await request(db.transaction(STORE, 'readwrite').objectStore(STORE).put(key, KEY_ID));
      } finally {
        db.close();
      }
    },
  };
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const jsonPart = (value: unknown) => base64url(new TextEncoder().encode(JSON.stringify(value)));

async function newKey(): Promise<DpopKey> {
  // extractable = false applies to the private key; the public half of a pair is always exportable.
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey);
  if (pub.kty !== 'EC' || pub.crv !== 'P-256' || !pub.x || !pub.y) throw new Error('unexpected public key');
  return { privateKey: pair.privateKey, jwk: { kty: 'EC', crv: 'P-256', x: pub.x, y: pub.y } };
}

let current: Promise<DpopKey> | null = null;

/** The browser's key: read once per document, made and stored the first time. A store that fails leaves it in memory. */
export function dpopKey(store: DpopKeyStore = indexedDbKeyStore()): Promise<DpopKey> {
  current ??= (async () => {
    try {
      const stored = await store.get();
      if (stored) return stored;
    } catch {
      // No IndexedDB here: a key for this document only.
    }
    const key = await newKey();
    try {
      await store.put(key);
    } catch {
      // Same: kept in memory.
    }
    return key;
  })();
  current.catch(() => {
    current = null; // WebCrypto missing: try again next call, still never blocking one.
  });
  return current;
}

/** Test hook and sign-out: the next proof reads (or makes) the key again. */
export function forgetDpopKey(): void {
  current = null;
}

/** RFC 9449 section 4.2: the target URI without query and fragment. */
export function htuOf(url: string): string {
  const u = new URL(url, typeof location !== 'undefined' ? location.href : undefined);
  return `${u.protocol}//${u.host}${u.pathname}`;
}

export interface ProofClaims {
  htm: string;
  htu: string;
  iat: number;
  jti: string;
  ath: string;
}

/** A signed DPoP proof (compact JWS, ES256) for one request. */
export async function createDpopProof(
  key: DpopKey,
  method: string,
  url: string,
  accessToken: string,
  now: () => number = Date.now,
  jti: () => string = () => crypto.randomUUID(),
): Promise<string> {
  const ath = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(accessToken))));
  const claims: ProofClaims = { htm: method.toUpperCase(), htu: htuOf(url), iat: Math.floor(now() / 1000), jti: jti(), ath };
  const signingInput = `${jsonPart({ typ: 'dpop+jwt', alg: 'ES256', jwk: key.jwk })}.${jsonPart(claims)}`;
  // WebCrypto ECDSA signatures are r || s (64 bytes for P-256), which is exactly the JWS ES256 encoding (RFC 7518 3.4).
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64url(new Uint8Array(sig))}`;
}

/**
 * The `DPoP` header value for one authenticated call, or null when the switch is off or anything failed. Never throws:
 * the call goes out either way.
 */
export async function dpopHeaderFor(method: string, url: string, accessToken: string, enabled = isDpopEnabled()): Promise<string | null> {
  if (!enabled || !accessToken) return null;
  try {
    if (typeof crypto === 'undefined' || !crypto.subtle) return null;
    return await createDpopProof(await dpopKey(), method, url, accessToken);
  } catch {
    return null;
  }
}
