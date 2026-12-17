// No keycloak_openid_client puts in extra_config a key the provider already has as its own attribute.
//
// Why: on 2026-12-17 the live Keycloak plan stopped with "Invalid extra_config key":
// `standard.token.exchange.enabled` sat in extra_config of agent-token-exchange.tf and mcp.tf, and the
// keycloak/keycloak provider (validateExtraConfig) refuses any key that is a json tag of
// OpenidClientAttributes. The check runs even when the resource has count = 0, so one bad key stops
// every keycloak-apply.sh. This list is that struct's tags in provider 5.10.0 (the version in
// terraform/keycloak/.terraform.lock.hcl); add new ones when the lock file moves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const OPENID_CLIENT_ATTRIBUTE_KEYS = new Set([
  'access.token.lifespan', 'backchannel.logout.revoke.offline.tokens', 'backchannel.logout.session.required',
  'backchannel.logout.url', 'client.offline.session.idle.timeout', 'client.offline.session.max.lifespan',
  'client.session.idle.timeout', 'client.session.max.lifespan', 'client_credentials.use_refresh_token',
  'consent.screen.text', 'display.on.consent.screen', 'dpop.bound.access.tokens', 'exclude.issuer.from.auth.response',
  'exclude.session.state.from.auth.response', 'frontchannel.logout.url', 'login_theme',
  'oauth2.device.authorization.grant.enabled', 'oauth2.device.code.lifespan', 'oauth2.device.polling.interval',
  'oauth2.jwt.authorization.grant.enabled', 'oauth2.jwt.authorization.grant.idp', 'pkce.code.challenge.method',
  'post.logout.redirect.uris', 'standard.token.exchange.enableRefreshRequestedTokenType',
  'standard.token.exchange.enabled', 'use.refresh.tokens',
]);

const dir = new URL('../../terraform/keycloak/', import.meta.url).pathname;

/** extra_config keys of every keycloak_openid_client in one file, with their line numbers. */
export function openidClientExtraConfigKeys(text) {
  const found = [];
  let inClient = false;
  let inExtra = false;
  let depth = 0;
  text.split('\n').forEach((line, i) => {
    const code = line.replace(/(#|\/\/).*$/, '');
    if (/^resource\s+"keycloak_openid_client"\s/.test(line)) { inClient = true; depth = 0; }
    if (inClient && /^\s*extra_config\s*=\s*\{/.test(code)) { inExtra = true; return; }
    if (inExtra) {
      if (/^\s*\}/.test(code)) { inExtra = false; return; }
      const m = code.match(/^\s*"([^"]+)"\s*=/) ?? code.match(/^\s*([A-Za-z0-9_.-]+)\s*=/);
      if (m) found.push({ key: m[1], line: i + 1 });
    }
    if (inClient) {
      depth += (code.match(/{/g) ?? []).length - (code.match(/}/g) ?? []).length;
      if (depth === 0 && /}/.test(code)) inClient = false;
    }
  });
  return found;
}

test('finds a key the provider refuses', () => {
  const tf = 'resource "keycloak_openid_client" "x" {\n  extra_config = {\n    "standard.token.exchange.enabled" = "true"\n    "resource_url" = "u"\n  }\n}\n';
  assert.deepEqual(openidClientExtraConfigKeys(tf).map((k) => k.key), ['standard.token.exchange.enabled', 'resource_url']);
});

test('no openid client in terraform/keycloak uses a provider attribute as an extra_config key', () => {
  const bad = readdirSync(dir).filter((n) => n.endsWith('.tf')).flatMap((name) =>
    openidClientExtraConfigKeys(readFileSync(join(dir, name), 'utf8'))
      .filter(({ key }) => OPENID_CLIENT_ATTRIBUTE_KEYS.has(key))
      .map(({ key, line }) => `${name}:${line} ${key}`));
  assert.deepEqual(bad, []);
});
