// DPoP proof verification (RFC 9449), LOG-ONLY: roadmap ficha 04, docs/design/roadmap/04-dpop.md, how to read the log:
// docs/security/dpop-log-only.md.
//
// DPOP_MODE=log checks the `DPoP` header of every authenticated request after the access token passed
// (middleware/auth.ts) and records the outcome; it never changes the answer. Anything else (the default) checks nothing.
//
// The checks of RFC 9449 section 4.3, in order, each with its outcome name:
//   missing         no DPoP header
//   multiple        more than one DPoP header (joined with a comma by the HTTP stack)
//   malformed       not a compact JWS of three base64url parts, over MAX_PROOF_CHARS, or the header/payload not JSON
//   bad_header      typ is not dpop+jwt
//   bad_alg         alg is not ES256 (the only one the SPA signs with; none, HS* and RS* never pass)
//   bad_jwk         jwk is not a public EC P-256 key (a private member `d`, a wrong curve or coordinates)
//   bad_signature   the signature does not verify with that jwk
//   htm_mismatch    htm is not the request method
//   htu_mismatch    htu (query and fragment ignored) is not the PUBLIC URL of the request (publicRequestUrl below)
//   stale_iat       iat missing or more than IAT_WINDOW_S away from now, either way
//   no_jti          jti missing or longer than 256 characters
//   ath_mismatch    ath is not base64url(SHA-256(access token))
//   jkt_mismatch    the token is bound (cnf.jkt) and the proof's key thumbprint (RFC 7638) is another one
//   replay          this key already used this jti inside the window
//   valid           everything above passed
//
// The replay store is in memory (DpopReplayStore): per process, lost on restart, at most REPLAY_MAX entries (the oldest
// is dropped past that and counted as `evicted`). Enough for log-only on the single self-hosted process; enforcing with
// more than one instance needs a shared store (docs/security/dpop-log-only.md has the table to add then).
//
// Nothing secret is logged: no token, no proof, no jti, no key; outcomes, the method and the first path segment only.
import type { Context } from 'hono';
import type { Env, KeycloakJwtPayload } from '../types';
import { base64urlToBytes, decodeJsonSegment, sha256Base64url } from './b64url';
import { clientIpConfig } from '../middleware/client-ip';
import { log } from '../observability/logger';

export const DPOP_OUTCOMES = [
  'valid',
  'missing',
  'multiple',
  'malformed',
  'bad_header',
  'bad_alg',
  'bad_jwk',
  'bad_signature',
  'htm_mismatch',
  'htu_mismatch',
  'stale_iat',
  'no_jti',
  'ath_mismatch',
  'jkt_mismatch',
  'replay',
] as const;
export type DpopOutcome = (typeof DPOP_OUTCOMES)[number];

/** Seconds either side of now that a proof's iat may be (the backend already tolerates 60 s of clock skew on tokens). */
export const IAT_WINDOW_S = 60;
export const MAX_PROOF_CHARS = 4096;
export const MAX_JTI_CHARS = 256;
export const REPLAY_MAX = 50_000;
/** One summary line per window with the counts of every outcome. */
export const SUMMARY_INTERVAL_MS = 15 * 60_000;

export type DpopMode = 'off' | 'log';

export function dpopMode(env: { DPOP_MODE?: string | undefined } | undefined): DpopMode {
  return env?.DPOP_MODE?.trim().toLowerCase() === 'log' ? 'log' : 'off';
}

// ---------------------------------------------------------------------------
// Replay store
// ---------------------------------------------------------------------------

export class DpopReplayStore {
  private readonly seen = new Map<string, number>();
  evicted = 0;
  constructor(private readonly max = REPLAY_MAX) {}

  /** True when `key` was not seen before (and records it until `expiresAtMs`); false for a replay. */
  firstUse(key: string, expiresAtMs: number, nowMs: number): boolean {
    const until = this.seen.get(key);
    if (until !== undefined && until > nowMs) return false;
    if (until !== undefined) this.seen.delete(key);
    if (this.seen.size >= this.max) {
      for (const [k, v] of this.seen) if (v <= nowMs) this.seen.delete(k);
      while (this.seen.size >= this.max) {
        this.seen.delete(this.seen.keys().next().value!);
        this.evicted += 1;
      }
    }
    this.seen.set(key, expiresAtMs);
    return true;
  }

  get size(): number {
    return this.seen.size;
  }
}

// ---------------------------------------------------------------------------
// The public URL of the request (htu)
// ---------------------------------------------------------------------------

/** The right-most value of a forwarding header, written by the proxy closest to us. */
function lastValue(value: string | undefined): string | undefined {
  const v = value?.split(',').pop()?.trim();
  return v ? v : undefined;
}

/**
 * The URL the browser called, which is what it signed in `htu`. The backend sees an internal URL (http://backend:8787)
 * behind Caddy, so:
 *   1. DPOP_PUBLIC_ORIGIN set (for example https://box.example): that origin and the request path. Preferred: no header
 *      is trusted.
 *   2. Else, with TRUSTED_PROXY_HOPS > 0 (the repo's trusted-proxy setting, middleware/client-ip.ts): scheme from
 *      X-Forwarded-Proto and host from X-Forwarded-Host, the right-most values, which our Caddy sets
 *      (deploy/selfhost/caddy/snippets.caddy, backend_routes).
 *   3. Else the request's own URL: with no trusted proxy, a client-sent X-Forwarded-* is never read.
 * Query and fragment are dropped (RFC 9449 section 4.3 ignores them).
 */
export function publicRequestUrl(
  requestUrl: string,
  headers: { get(name: string): string | undefined },
  env: Pick<Env, 'DPOP_PUBLIC_ORIGIN' | 'TRUSTED_PROXY_HOPS' | 'CLIENT_IP_HEADER'> | undefined,
): string {
  const own = new URL(requestUrl);
  const configured = env?.DPOP_PUBLIC_ORIGIN?.trim();
  if (configured) {
    try {
      const o = new URL(configured);
      return `${o.protocol}//${o.host}${own.pathname}`;
    } catch {
      // A malformed setting falls through to the headers, and is visible as htu_mismatch in the log.
    }
  }
  if (clientIpConfig(env as Record<string, string> | undefined).hops > 0) {
    const proto = lastValue(headers.get('x-forwarded-proto'))?.toLowerCase();
    const host = lastValue(headers.get('x-forwarded-host'));
    if ((proto === 'https' || proto === 'http') && host && /^[A-Za-z0-9.\-:[\]]+$/.test(host)) {
      try {
        const u = new URL(`${proto}://${host}`);
        return `${u.protocol}//${u.host}${own.pathname}`;
      } catch {
        // fall through
      }
    }
  }
  return `${own.protocol}//${own.host}${own.pathname}`;
}

/** Scheme and host lower-cased, default port dropped, no query or fragment; null when it is not an http(s) URL. */
export function normaliseHtu(value: string): string | null {
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The proof
// ---------------------------------------------------------------------------

interface EcJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

function publicP256(jwk: unknown): EcJwk | null {
  if (jwk === null || typeof jwk !== 'object' || Array.isArray(jwk)) return null;
  const k = jwk as Record<string, unknown>;
  if ('d' in k) return null; // a private key in a header is never accepted
  if (k.kty !== 'EC' || k.crv !== 'P-256' || typeof k.x !== 'string' || typeof k.y !== 'string') return null;
  try {
    if (base64urlToBytes(k.x).length !== 32 || base64urlToBytes(k.y).length !== 32) return null;
  } catch {
    return null;
  }
  return { kty: 'EC', crv: 'P-256', x: k.x, y: k.y };
}

/** RFC 7638 thumbprint of an EC key: the required members in lexicographic order, no spaces. */
export function jwkThumbprint(jwk: EcJwk): Promise<string> {
  return sha256Base64url(`{"crv":"${jwk.crv}","kty":"${jwk.kty}","x":"${jwk.x}","y":"${jwk.y}"}`);
}

export interface DpopCheck {
  /** The raw DPoP header value, undefined when absent. */
  proof: string | undefined;
  method: string;
  /** publicRequestUrl of the request. */
  url: string;
  accessToken: string;
  /** cnf.jkt of the access token, when it is bound. */
  boundJkt?: string | undefined;
  nowMs: number;
}

export interface DpopResult {
  outcome: DpopOutcome;
  /** The proof key's thumbprint once the signature verified. */
  jkt?: string;
}

export async function verifyDpopProof(input: DpopCheck, replay: DpopReplayStore): Promise<DpopResult> {
  const { proof } = input;
  if (proof === undefined || proof.trim() === '') return { outcome: 'missing' };
  if (proof.includes(',')) return { outcome: 'multiple' };
  if (proof.length > MAX_PROOF_CHARS) return { outcome: 'malformed' };
  const parts = proof.trim().split('.');
  if (parts.length !== 3) return { outcome: 'malformed' };
  const [h, p, s] = parts as [string, string, string];
  const header = decodeJsonSegment(h);
  const payload = decodeJsonSegment(p);
  if (!header || !payload) return { outcome: 'malformed' };
  if (header.typ !== 'dpop+jwt') return { outcome: 'bad_header' };
  if (header.alg !== 'ES256') return { outcome: 'bad_alg' };
  const jwk = publicP256(header.jwk);
  if (!jwk) return { outcome: 'bad_jwk' };

  let signature: Uint8Array;
  try {
    signature = base64urlToBytes(s);
  } catch {
    return { outcome: 'malformed' };
  }
  if (signature.length !== 64) return { outcome: 'bad_signature' };
  let verified: boolean;
  try {
    const key = await crypto.subtle.importKey('jwk', { ...jwk, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    verified = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, new TextEncoder().encode(`${h}.${p}`));
  } catch {
    return { outcome: 'bad_jwk' };
  }
  if (!verified) return { outcome: 'bad_signature' };
  const jkt = await jwkThumbprint(jwk);

  if (payload.htm !== input.method.toUpperCase()) return { outcome: 'htm_mismatch', jkt };
  const htu = typeof payload.htu === 'string' ? normaliseHtu(payload.htu) : null;
  if (htu === null || htu !== normaliseHtu(input.url)) return { outcome: 'htu_mismatch', jkt };
  const now = Math.floor(input.nowMs / 1000);
  const iat = payload.iat;
  if (typeof iat !== 'number' || !Number.isFinite(iat) || Math.abs(iat - now) > IAT_WINDOW_S) return { outcome: 'stale_iat', jkt };
  const jti = payload.jti;
  if (typeof jti !== 'string' || jti === '' || jti.length > MAX_JTI_CHARS) return { outcome: 'no_jti', jkt };
  if (payload.ath !== (await sha256Base64url(input.accessToken))) return { outcome: 'ath_mismatch', jkt };
  if (input.boundJkt !== undefined && input.boundJkt !== jkt) return { outcome: 'jkt_mismatch', jkt };
  // Last, so a proof that fails another check never takes a jti slot. Kept until the latest iat that still passes.
  if (!replay.firstUse(`${jkt}:${jti}`, (iat + IAT_WINDOW_S) * 1000 + 1000, input.nowMs)) return { outcome: 'replay', jkt };
  return { outcome: 'valid', jkt };
}

// ---------------------------------------------------------------------------
// Log-only observation in the auth middleware
// ---------------------------------------------------------------------------

type Counts = Record<DpopOutcome, number>;
const zero = (): Counts => Object.fromEntries(DPOP_OUTCOMES.map((o) => [o, 0])) as Counts;

const state = {
  replay: new DpopReplayStore(),
  total: zero(),
  window: zero(),
  windowStart: Date.now(),
};

/** In-process counters since start (the summary lines in the log are the durable record). */
export function dpopCounters(): { total: Counts; replayStoreSize: number; evicted: number } {
  return { total: { ...state.total }, replayStoreSize: state.replay.size, evicted: state.replay.evicted };
}

/** Test hook. */
export function __resetDpopForTests(store = new DpopReplayStore()): void {
  state.replay = store;
  state.total = zero();
  state.window = zero();
  state.windowStart = Date.now();
}

/** `/api/trips/12/days` -> `/api/trips`: enough to tell the calls apart, never an id or a feed token. */
function routeClass(path: string): string {
  const m = /^\/api\/[a-z][a-z-]{0,30}/.exec(path);
  return m ? m[0] : '/';
}

function boundJktOf(payload: KeycloakJwtPayload): string | undefined {
  const jkt = (payload as { cnf?: { jkt?: unknown } }).cnf?.jkt;
  return typeof jkt === 'string' ? jkt : undefined;
}

/**
 * Checks the request's proof and records the outcome. Never throws and never changes the response: log-only.
 * Called by middleware/auth.ts after the access token verified, only when DPOP_MODE=log.
 */
export async function observeDpop<E extends { Bindings: Env }>(c: Context<E>, accessToken: string, payload: KeycloakJwtPayload): Promise<DpopOutcome | null> {
  try {
    const nowMs = Date.now();
    const boundJkt = boundJktOf(payload);
    const result = await verifyDpopProof(
      {
        proof: c.req.header('DPoP'),
        method: c.req.method,
        url: publicRequestUrl(c.req.url, { get: (n) => c.req.header(n) }, c.env),
        accessToken,
        boundJkt,
        nowMs,
      },
      state.replay,
    );
    state.total[result.outcome] += 1;
    state.window[result.outcome] += 1;
    if (result.outcome !== 'valid') {
      log.info('auth.dpop', { outcome: result.outcome, method: c.req.method, route: routeClass(c.req.path), bound: boundJkt !== undefined });
    }
    if (nowMs - state.windowStart >= SUMMARY_INTERVAL_MS) {
      log.info('auth.dpop_summary', { window_min: Math.round((nowMs - state.windowStart) / 60_000), ...state.window, evicted: state.replay.evicted });
      state.window = zero();
      state.windowStart = nowMs;
    }
    return result.outcome;
  } catch (err) {
    log.warn('auth.dpop_error', { reason: err instanceof Error ? err.name : 'unknown' });
    return null;
  }
}
