// How the remote MCP server gets a token for the TPlan API (roadmap ficha 09; delegation design in
// docs/design/mcp-oauth-keycloak.md, "Delegación con Token Exchange"; ficha 05 owns Token Exchange for the backend).
//
// The rule (MCP spec 2026-07-28, Authorization, Token Handling: "MCP servers MUST NOT accept or transit any other
// tokens"; Security Best Practices, "Token Passthrough"): the token a client sends to /mcp is issued for this MCP
// server and stays here. The API is called with a DIFFERENT token, obtained by OAuth 2.0 Token Exchange (RFC 8693)
// with audience japan-trip-api and the API scope the tool needs (tplan:read today).
//
// The seam: the HTTP server takes any object with `tokenFor({ subjectToken, claims, apiScope })` that resolves to an
// API access token. createTokenExchangeSource() below is the reference one (a plain RFC 8693 request to Keycloak).
// If ficha 05 later puts exchange behind a backend helper or endpoint, inject that instead; nothing else changes.
// With no source configured, every tool answers "delegation not configured" and the API is never called.

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
/** Most bytes of a token endpoint answer read. */
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;

export class DelegationError extends Error {
  name = 'DelegationError';
}

/** A source that refuses: what the server uses until exchange is configured. Never falls back to the client token. */
export const unconfiguredSource = Object.freeze({
  async tokenFor() {
    throw new DelegationError('the MCP server has no delegation to the TPlan API configured (token exchange, see the runbook)');
  },
});

/**
 * RFC 8693 token exchange against the authorization server's token endpoint, authenticated as the MCP server's own
 * confidential client (client_secret_basic). Keycloak Standard Token Exchange (V2) requires the subject token's aud
 * to name the requesting client; that is why the Keycloak client of the MCP server has the resource URL as its
 * client_id (terraform/keycloak/mcp.tf).
 */
export function createTokenExchangeSource({ tokenEndpoint, clientId, clientSecret, audience, fetch: fetchImpl = globalThis.fetch }) {
  if (!tokenEndpoint || !clientId || !clientSecret || !audience) throw new Error('token exchange needs tokenEndpoint, clientId, clientSecret and audience');
  const basic = Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64');

  return {
    async tokenFor({ subjectToken, apiScope }) {
      const form = new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT,
        subject_token: subjectToken,
        subject_token_type: ACCESS_TOKEN_TYPE,
        requested_token_type: ACCESS_TOKEN_TYPE,
        audience,
        scope: apiScope,
      });
      let res;
      try {
        res = await fetchImpl(tokenEndpoint, {
          method: 'POST',
          headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: form.toString(),
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        throw new DelegationError('the authorization server did not answer the token exchange');
      }
      const text = await res.text();
      if (!res.ok) throw new DelegationError(`the authorization server refused the token exchange (${res.status})`);
      if (text.length > MAX_TOKEN_RESPONSE_BYTES) throw new DelegationError('the token exchange answer is too large');
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        throw new DelegationError('the token exchange answer is not JSON');
      }
      const token = body?.access_token;
      if (typeof token !== 'string' || token.length === 0) throw new DelegationError('the token exchange answer has no access token');
      // Defence in depth: an exchange that hands back the very token it got is passthrough by another name.
      if (token === subjectToken) throw new DelegationError('the token exchange returned the client token unchanged');
      if (body.token_type !== undefined && String(body.token_type).toLowerCase() !== 'bearer') throw new DelegationError('the token exchange returned a token that is not a bearer token');
      return token;
    },
  };
}
