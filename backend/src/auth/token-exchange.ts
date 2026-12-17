// OAuth 2.0 Token Exchange (RFC 8693) against Keycloak's standard token exchange (v2, supported since 26.2) for the
// planner agent: roadmap ficha 05, docs/design/roadmap/05-token-exchange-agente.md, runbook
// docs/security/agent-token-exchange-runbook.md.
//
// The backend's confidential client (AGENT_TOKEN_EXCHANGE_CLIENT_ID, default tplan-agent-runtime) trades the person's
// access token (the subject token, already verified by middleware/auth.ts) for a short-lived token with ONE audience
// and ONLY the scopes asked for (default tplan:read). The agent then acts with that token's grant, not the person's.
//
// What is checked on the answer, failing closed (TokenExchangeError) on any miss:
//   - HTTP 200, JSON, access_token a compact JWS of at most 8 KiB, token_type Bearer, issued_token_type access_token
//   - iss is the realm's issuer, sub is the subject token's sub, azp is our client, aud names the audience asked for
//   - exp in the future and at most MAX_DELEGATED_TTL_S after iat: a long-lived delegated token is refused
//   - every tplan:* scope it carries was asked for (an exchange must narrow, never widen) and the first one asked is there
// The signature is not checked again: the token comes straight from the token endpoint over the backend's own
// connection, which is how an OAuth client receives any token (RFC 6749 section 5.1); it never comes from a caller.
//
// Cache: per subject token (by its SHA-256, the token itself is not kept as a key), audience and scope, reused while it
// has more than the caller's margin left; at most CACHE_MAX entries, expired ones dropped first. In this process only,
// like the rate limiter's memory store: a restart only costs one more exchange.
//
// Never logged: the subject token, the exchanged token, the client secret, the token endpoint's error_description.
import type { Env } from '../types';
import { decodeJsonSegment, sha256Base64url } from './b64url';
import { keycloakEndpoints } from './keycloak';
import { log } from '../observability/logger';

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
export const DEFAULT_AGENT_CLIENT_ID = 'tplan-agent-runtime';
export const DEFAULT_AGENT_AUDIENCE = 'japan-trip-api';
export const DEFAULT_AGENT_SCOPE = 'tplan:read';
/** The ficha asks for 5 minutes; anything above 10 is a realm setting we did not agree to. */
export const MAX_DELEGATED_TTL_S = 600;
export const TOKEN_EXCHANGE_TIMEOUT_MS = 4000;
export const CACHE_MAX = 1000;
const MAX_TOKEN_CHARS = 8192;
const MAX_RESPONSE_CHARS = 64_000;

export type TokenExchangeFailure =
  /** The switch is on but the client secret, the base URL or the realm is missing. */
  | 'not_configured'
  /** Network error, timeout, redirect or a 5xx: Keycloak could not be asked. */
  | 'unavailable'
  /** Keycloak answered 4xx: the client, its permission or the subject token was refused. */
  | 'refused'
  /** A 200 whose body is not a usable token. */
  | 'bad_response'
  /** The token is for someone else, another client or audience, lives too long, or carries more than was asked. */
  | 'too_broad';

export class TokenExchangeError extends Error {
  readonly kind: TokenExchangeFailure;
  constructor(kind: TokenExchangeFailure, detail?: string) {
    super(`token exchange failed: ${kind}${detail ? ` (${detail})` : ''}`);
    this.name = 'TokenExchangeError';
    this.kind = kind;
  }
}

type ExchangeEnv = Pick<
  Env,
  | 'KEYCLOAK_URL'
  | 'KEYCLOAK_REALM'
  | 'KEYCLOAK_ISSUER'
  | 'KEYCLOAK_JWKS_URL'
  | 'KEYCLOAK_ADMIN_URL'
  | 'AGENT_TOKEN_EXCHANGE_CLIENT_ID'
  | 'AGENT_TOKEN_EXCHANGE_CLIENT_SECRET'
  | 'AGENT_TOKEN_EXCHANGE_AUDIENCE'
  | 'AGENT_TOKEN_EXCHANGE_SCOPE'
>;

export interface TokenExchangeConfig {
  tokenUrl: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  audience: string;
  /** In request order; the first is the one the agent needs. */
  scopes: string[];
}

const trimSlashes = (u: string) => u.trim().replace(/\/+$/, '');
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]{1,64}$/; // RFC 6749 section 3.3 scope-token

/** null when the exchange cannot be made (no secret, no Keycloak URL or no realm). */
export function tokenExchangeConfig(env: ExchangeEnv): TokenExchangeConfig | null {
  const base = trimSlashes(env.KEYCLOAK_ADMIN_URL?.trim() ? env.KEYCLOAK_ADMIN_URL : (env.KEYCLOAK_URL ?? ''));
  const realm = (env.KEYCLOAK_REALM ?? '').trim();
  const clientSecret = env.AGENT_TOKEN_EXCHANGE_CLIENT_SECRET ?? '';
  if (base === '' || realm === '' || clientSecret.trim() === '') return null;
  const scopes = (env.AGENT_TOKEN_EXCHANGE_SCOPE?.trim() || DEFAULT_AGENT_SCOPE).split(/\s+/).filter((s) => SCOPE_TOKEN.test(s));
  return {
    tokenUrl: `${base}/realms/${encodeURIComponent(realm)}/protocol/openid-connect/token`,
    issuer: keycloakEndpoints(env).issuer,
    clientId: env.AGENT_TOKEN_EXCHANGE_CLIENT_ID?.trim() || DEFAULT_AGENT_CLIENT_ID,
    clientSecret,
    audience: env.AGENT_TOKEN_EXCHANGE_AUDIENCE?.trim() || DEFAULT_AGENT_AUDIENCE,
    scopes: scopes.length > 0 ? scopes : [DEFAULT_AGENT_SCOPE],
  };
}

/** The exchanged token and what it grants. `accessToken` is for Keycloak-facing calls only; never log it. */
export interface DelegatedToken {
  accessToken: string;
  sub: string;
  azp: string;
  audience: string[];
  scopes: ReadonlySet<string>;
  /** epoch ms */
  expiresAt: number;
}

export interface TokenExchangeCounters {
  exchanged: number;
  cacheHits: number;
  failures: Record<TokenExchangeFailure, number>;
}

const counters: TokenExchangeCounters = {
  exchanged: 0,
  cacheHits: 0,
  failures: { not_configured: 0, unavailable: 0, refused: 0, bad_response: 0, too_broad: 0 },
};
const cache = new Map<string, DelegatedToken>();

export function tokenExchangeCounters(): TokenExchangeCounters {
  return { exchanged: counters.exchanged, cacheHits: counters.cacheHits, failures: { ...counters.failures } };
}

/** Test hook: empty cache and zero counters. */
export function __resetTokenExchangeForTests(): void {
  cache.clear();
  counters.exchanged = 0;
  counters.cacheHits = 0;
  for (const k of Object.keys(counters.failures) as TokenExchangeFailure[]) counters.failures[k] = 0;
}

let timeoutMs = TOKEN_EXCHANGE_TIMEOUT_MS;
/** Test hook (a real timeout test cannot wait 4 s). */
export function __setTokenExchangeTimeoutForTests(ms: number | undefined): void {
  timeoutMs = ms ?? TOKEN_EXCHANGE_TIMEOUT_MS;
}

function fail(kind: TokenExchangeFailure, fields: Record<string, unknown> = {}): never {
  counters.failures[kind] += 1;
  log.warn('agent.token_exchange_failed', { kind, ...fields });
  throw new TokenExchangeError(kind);
}

/** An OAuth error code is a short word (RFC 6749 section 5.2); anything else is not echoed into the log. */
function oauthErrorCode(text: string): string | undefined {
  try {
    const code = (JSON.parse(text) as { error?: unknown } | null)?.error;
    return typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

function audienceList(aud: unknown): string[] {
  if (typeof aud === 'string') return [aud];
  return Array.isArray(aud) ? aud.filter((a): a is string => typeof a === 'string') : [];
}

/** Checks the answer's token against what was asked. Exported for the tests of each rule. */
export function checkDelegatedToken(
  accessToken: string,
  cfg: TokenExchangeConfig,
  expectedSub: string,
  nowMs: number,
): DelegatedToken {
  const parts = accessToken.split('.');
  const claims = parts.length === 3 ? decodeJsonSegment(parts[1]!) : null;
  if (!claims) fail('bad_response', { reason: 'not_a_jwt' });
  const now = Math.floor(nowMs / 1000);
  const { iss, sub, azp, exp, iat } = claims;
  if (iss !== cfg.issuer) fail('too_broad', { reason: 'issuer' });
  if (sub !== expectedSub) fail('too_broad', { reason: 'subject' });
  if (azp !== cfg.clientId) fail('too_broad', { reason: 'azp' });
  const audience = audienceList(claims.aud);
  if (!audience.includes(cfg.audience)) fail('too_broad', { reason: 'audience' });
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= now) fail('bad_response', { reason: 'expired' });
  const issued = typeof iat === 'number' && Number.isFinite(iat) ? iat : now;
  if (exp - issued > MAX_DELEGATED_TTL_S) fail('too_broad', { reason: 'lifetime', ttl_s: exp - issued });
  const scopes = new Set(typeof claims.scope === 'string' ? claims.scope.split(' ').filter((s) => s !== '') : []);
  const widened = [...scopes].filter((s) => s.startsWith('tplan:') && !cfg.scopes.includes(s));
  if (widened.length > 0) fail('too_broad', { reason: 'scope', extra: widened.slice(0, 5) });
  if (!scopes.has(cfg.scopes[0]!)) fail('too_broad', { reason: 'scope_missing' });
  return { accessToken, sub: expectedSub, azp: cfg.clientId, audience, scopes, expiresAt: exp * 1000 };
}

export interface ExchangeOptions {
  /** Reuse a cached token only when it still has more than this left (the agent passes its run deadline). */
  minRemainingMs: number;
  now?: () => number;
}

/**
 * The delegated token for this subject token: from the cache when it outlives `minRemainingMs`, else a new exchange.
 * Throws TokenExchangeError (already logged and counted) on any failure.
 */
export async function exchangeForAgent(
  env: ExchangeEnv,
  subjectToken: string,
  expectedSub: string,
  opts: ExchangeOptions,
): Promise<DelegatedToken> {
  const cfg = tokenExchangeConfig(env);
  if (!cfg) fail('not_configured');
  const now = opts.now ?? Date.now;
  const key = `${await sha256Base64url(subjectToken)}|${cfg.clientId}|${cfg.audience}|${cfg.scopes.join(' ')}`;
  const hit = cache.get(key);
  if (hit && hit.expiresAt - now() > opts.minRemainingMs) {
    counters.cacheHits += 1;
    return hit;
  }
  if (hit) cache.delete(key);

  let status: number;
  let text: string;
  try {
    const res = await fetch(cfg.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        // RFC 6749 section 2.3.1: both parts form-urlencoded before Basic.
        Authorization: `Basic ${btoa(`${encodeURIComponent(cfg.clientId)}:${encodeURIComponent(cfg.clientSecret)}`)}`,
      },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        subject_token: subjectToken,
        subject_token_type: ACCESS_TOKEN_TYPE,
        requested_token_type: ACCESS_TOKEN_TYPE,
        audience: cfg.audience,
        scope: cfg.scopes.join(' '),
      }).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    status = res.status;
    text = (await res.text()).slice(0, MAX_RESPONSE_CHARS);
  } catch (err) {
    fail('unavailable', { reason: err instanceof Error ? err.name : 'unknown' });
  }
  if (status >= 500) fail('unavailable', { status });
  if (status !== 200) fail('refused', { status, error: oauthErrorCode(text) });

  let body: { access_token?: unknown; token_type?: unknown; issued_token_type?: unknown } | null;
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    fail('bad_response', { reason: 'not_json' });
  }
  const token = body?.access_token;
  if (typeof token !== 'string' || token === '' || token.length > MAX_TOKEN_CHARS) fail('bad_response', { reason: 'no_access_token' });
  if (typeof body?.token_type !== 'string' || body.token_type.toLowerCase() !== 'bearer') fail('bad_response', { reason: 'token_type' });
  if (body.issued_token_type !== undefined && body.issued_token_type !== ACCESS_TOKEN_TYPE) {
    fail('bad_response', { reason: 'issued_token_type' });
  }

  const delegated = checkDelegatedToken(token, cfg, expectedSub, now());
  counters.exchanged += 1;
  if (cache.size >= CACHE_MAX) {
    for (const [k, v] of cache) if (v.expiresAt <= now()) cache.delete(k);
    while (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
  cache.set(key, delegated);
  log.info('agent.token_exchange', { ttl_s: Math.round((delegated.expiresAt - now()) / 1000), scopes: [...delegated.scopes].filter((s) => s.startsWith('tplan:')) });
  return delegated;
}
