// Ficha 05: the backend's defaults and the realm's prepared client must agree, and the client must stay off by default.
// The Terraform plan itself is checked by terraform/keycloak/tests/agent-token-exchange.tftest.hcl (CI, mocked provider);
// this guard runs without Terraform.
// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_AGENT_AUDIENCE, DEFAULT_AGENT_CLIENT_ID, DEFAULT_AGENT_SCOPE, MAX_DELEGATED_TTL_S } from './token-exchange';

const TF = resolve(__dirname, '../../../terraform/keycloak');
const src = readFileSync(resolve(TF, 'agent-token-exchange.tf'), 'utf8');
const vars = readFileSync(resolve(TF, 'variables.tf'), 'utf8');
const main = readFileSync(resolve(TF, 'main.tf'), 'utf8');

function block(text: string, head: string): string {
  const start = text.indexOf(head);
  expect(start, `${head} not found`).toBeGreaterThanOrEqual(0);
  return text.slice(start, text.indexOf('\n}', start) + 2);
}

describe('terraform/keycloak/agent-token-exchange.tf', () => {
  it('is off by default: every resource counts on agent_token_exchange, whose default is false', () => {
    const resources = [...src.matchAll(/^resource "[^"]+" "[^"]+" \{\n  count = ([^\n]+)/gm)];
    expect(resources.length).toBe(6);
    for (const r of resources) expect(r[1]).toMatch(/^var\.agent_token_exchange( && .+)? \? 1 : 0$/);
    expect(block(vars, 'variable "agent_token_exchange" {')).toMatch(/default\s+= false/);
  });

  it('names the client, audience and scope the backend asks for by default', () => {
    expect(src).toContain(`agent_runtime_client_id = "${DEFAULT_AGENT_CLIENT_ID}"`);
    const api = block(main, 'resource "keycloak_openid_client" "japan_trip_api" {');
    expect(api).toContain(`client_id = "${DEFAULT_AGENT_AUDIENCE}"`);
    expect(block(src, 'resource "keycloak_openid_audience_protocol_mapper" "agent_runtime_api_audience" {')).toContain(
      'included_client_audience = keycloak_openid_client.japan_trip_api.client_id',
    );
    expect(block(src, 'resource "keycloak_openid_client_optional_scopes" "agent_runtime" {')).toContain(
      `optional_scopes = [keycloak_openid_client_scope.tplan["${DEFAULT_AGENT_SCOPE}"].name]`,
    );
  });

  it('the runtime client only exchanges, and its tokens live within what the backend accepts', () => {
    const client = block(src, 'resource "keycloak_openid_client" "agent_runtime" {');
    for (const flow of ['standard_flow_enabled', 'implicit_flow_enabled', 'direct_access_grants_enabled', 'service_accounts_enabled', 'full_scope_allowed']) {
      expect(client).toMatch(new RegExp(`${flow}\\s+= false`));
    }
    // Provider 5.10 rejects the attribute inside extra_config; it is a top-level argument.
    expect(client).toMatch(/standard_token_exchange_enabled\s+= true/);
    expect(client).not.toContain('"standard.token.exchange.enabled"');
    const lifespan = Number(/access_token_lifespan = "(\d+)"/.exec(client)?.[1]);
    expect(lifespan).toBeGreaterThan(0);
    expect(lifespan).toBeLessThanOrEqual(MAX_DELEGATED_TTL_S);
  });
});
