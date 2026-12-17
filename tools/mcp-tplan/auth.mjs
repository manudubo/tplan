// OAuth 2.1 resource-server side of the TPlan MCP server (roadmap ficha 09, MCP authorization spec 2026-07-28).
// Hand-written with node:crypto and fetch: the lockfile has no MCP SDK and no JOSE library, and adding one is a
// dependency the owner reviews (AGENTS.md, Hard limits).
//
// What a token must be to reach a tool (docs/design/mcp-oauth-keycloak.md, "Validación del token en el MCP"):
//   - a JWS signed by a key of the authorization server's JWKS (RS256, PS256 or ES256; never "none" or HMAC);
//   - iss equal to the configured issuer (the Keycloak realm URL), character for character;
//   - aud naming this MCP server's canonical resource URL (RFC 8707 / RFC 9728 "resource");
//   - exp in the future and nbf / iat not in the future (small leeway for clock skew);
//   - azp one of the MCP clients this server knows (tplan-mcp-client by default);
//   - typ, when present, "Bearer" (Keycloak's access-token marker): an ID token or a refresh token is refused;
//   - the scope a tool asks for, checked per call by hasScope().
// Every failure is an AuthError with error "invalid_token" (RFC 6750 section 3.1); the caller answers 401.

import { createPublicKey, verify as cryptoVerify, constants as cryptoConstants } from 'node:crypto';

/** Longest bearer token accepted, in bytes: a Keycloak access token is about 1 to 2 KB. */
export const MAX_TOKEN_BYTES = 8 * 1024;
/** Most bytes of a JWKS document read. */
export const MAX_JWKS_BYTES = 64 * 1024;
/** Clock skew tolerated on exp, nbf and iat, in seconds. */
export const DEFAULT_LEEWAY_SECONDS = 5;

/** Scopes that imply others ("Servers MUST account for scope hierarchies", spec 2026-07-28, Step-Up). */
export const SCOPE_IMPLIES = Object.freeze({ 'tplan-mcp:write': ['tplan-mcp:read'] });

export class AuthError extends Error {
  /** @param {string} description shown to the client in error_description; never carries the token */
  constructor(description) {
    super(description);
    this.error = 'invalid_token';
  }
}

const ALGORITHMS = {
  RS256: { kty: 'RSA', options: (key) => key },
  PS256: { kty: 'RSA', options: (key) => ({ key, padding: cryptoConstants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }) },
  ES256: { kty: 'EC', options: (key) => ({ key, dsaEncoding: 'ieee-p1363' }) },
};

/**
 * The canonical form of a resource identifier (RFC 8707 section 2, spec "Canonical Server URI"): lowercase scheme
 * and host (the URL parser does that), no fragment, no trailing slash. null when it is not an absolute http(s) URL.
 */
export function canonicalResource(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}${url.search}`;
}

function b64urlJson(part) {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
}

/** The scopes of a token's scope claim, as a set (RFC 8693 section 4.2: space-separated). */
export function grantedScopes(claims) {
  return new Set(typeof claims?.scope === 'string' ? claims.scope.split(' ').filter((s) => s !== '') : []);
}

/** True when the granted scopes satisfy `needed`, directly or through SCOPE_IMPLIES. */
export function hasScope(granted, needed) {
  if (granted.has(needed)) return true;
  for (const s of granted) if ((SCOPE_IMPLIES[s] ?? []).includes(needed)) return true;
  return false;
}

/**
 * A JWKS cache over fetch. Keys are re-read after `ttlMs`, and at most once every `minRefreshMs` when a token names
 * a kid the cache does not have (key rotation), so a stream of forged kids cannot hammer the authorization server.
 */
export function createJwksCache({ url, fetch: fetchImpl = globalThis.fetch, ttlMs = 10 * 60_000, minRefreshMs = 30_000, now = () => Date.now() }) {
  let keys = null;
  let fetchedAt = -Infinity;
  let inflight = null;

  async function refresh() {
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const res = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`JWKS answered ${res.status}`);
        const text = await res.text();
        if (text.length > MAX_JWKS_BYTES) throw new Error('JWKS too large');
        const doc = JSON.parse(text);
        if (!doc || !Array.isArray(doc.keys)) throw new Error('JWKS has no keys');
        keys = doc.keys.filter((k) => k && typeof k === 'object' && (k.use === undefined || k.use === 'sig'));
        fetchedAt = now();
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  function find(kid, alg) {
    const kty = ALGORITHMS[alg].kty;
    const candidates = (keys ?? []).filter((k) => k.kty === kty && (k.alg === undefined || k.alg === alg));
    if (kid !== undefined) return candidates.find((k) => k.kid === kid) ?? null;
    return candidates.length === 1 ? candidates[0] : null;
  }

  return {
    /** The JWK for this kid and alg, or null. Throws only when the JWKS cannot be read at all. */
    async getKey(kid, alg) {
      if (keys === null || now() - fetchedAt > ttlMs) await refresh();
      let key = find(kid, alg);
      if (!key && now() - fetchedAt >= minRefreshMs) {
        await refresh();
        key = find(kid, alg);
      }
      return key;
    },
  };
}

/**
 * A verifier bound to one issuer, one resource and a set of MCP clients. `verify(token)` resolves to
 * `{ claims, scopes }` or rejects with AuthError.
 */
export function createTokenVerifier({ issuer, resource, allowedAzp, jwks, now = () => Date.now(), leewaySeconds = DEFAULT_LEEWAY_SECONDS }) {
  const wanted = canonicalResource(resource);
  if (!wanted) throw new Error('resource must be an absolute http(s) URL');
  if (typeof issuer !== 'string' || !canonicalResource(issuer)) throw new Error('issuer must be an absolute http(s) URL');
  const azps = new Set(allowedAzp);

  async function verify(token) {
    if (typeof token !== 'string' || token.length === 0) throw new AuthError('no token');
    if (Buffer.byteLength(token, 'utf8') > MAX_TOKEN_BYTES) throw new AuthError('token too large');
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]*$/.test(p))) throw new AuthError('malformed token');
    const header = b64urlJson(parts[0]);
    const claims = b64urlJson(parts[1]);
    if (!header || typeof header !== 'object' || !claims || typeof claims !== 'object' || Array.isArray(claims)) throw new AuthError('malformed token');
    const alg = header.alg;
    if (typeof alg !== 'string' || !Object.hasOwn(ALGORITHMS, alg)) throw new AuthError('unsupported algorithm');
    if (header.crit !== undefined) throw new AuthError('unsupported critical header');

    let jwk;
    try {
      jwk = await jwks.getKey(typeof header.kid === 'string' ? header.kid : undefined, alg);
    } catch {
      throw new AuthError('signing keys unavailable');
    }
    if (!jwk) throw new AuthError('unknown signing key');
    let ok = false;
    try {
      const key = createPublicKey({ key: jwk, format: 'jwk' });
      ok = cryptoVerify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), ALGORITHMS[alg].options(key), Buffer.from(parts[2], 'base64url'));
    } catch {
      ok = false;
    }
    if (!ok) throw new AuthError('bad signature');

    if (claims.iss !== issuer) throw new AuthError('wrong issuer');
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!auds.some((a) => canonicalResource(a) === wanted)) throw new AuthError('token not issued for this resource');
    const t = Math.floor(now() / 1000);
    if (typeof claims.exp !== 'number') throw new AuthError('token has no expiry');
    if (claims.exp + leewaySeconds <= t) throw new AuthError('token expired');
    if (typeof claims.nbf === 'number' && claims.nbf - leewaySeconds > t) throw new AuthError('token not yet valid');
    if (typeof claims.iat === 'number' && claims.iat - leewaySeconds > t) throw new AuthError('token issued in the future');
    if (claims.typ !== undefined && claims.typ !== 'Bearer') throw new AuthError('not an access token');
    if (typeof claims.azp !== 'string' || !azps.has(claims.azp)) throw new AuthError('client not allowed');
    if (typeof claims.sub !== 'string' || claims.sub.length === 0) throw new AuthError('token has no subject');
    return { claims, scopes: grantedScopes(claims) };
  }

  return { verify, resource: wanted, issuer };
}
