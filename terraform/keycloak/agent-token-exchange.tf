# Roadmap ficha 05 (docs/design/roadmap/05-token-exchange-agente.md). PREPARED, NOT APPLIED: agent_token_exchange
# defaults to false, so a plan with the current tfvars changes nothing. Steps: docs/security/agent-token-exchange-runbook.md.
#
# The planner agent acts with a token the backend gets by OAuth 2.0 Token Exchange (RFC 8693, Keycloak standard token
# exchange v2, supported since 26.2) instead of the person's own token (backend/src/auth/token-exchange.ts):
#
#   subject token   the SPA's access token, which must name the requester in `aud` (standard token exchange v2 rule),
#                   hence the audience mapper on the SPA client below
#   requester       tplan-agent-runtime, confidential, no flow of its own, token exchange only
#   asked for       audience japan-trip-api, scope tplan:read; the answer is checked again in the backend, which refuses
#                   any other person, client or audience, a lifetime over 10 minutes or a tplan scope it did not ask for
#
# Versioning: docs/practices/keycloak-theme-flow-versioning.md asks a -vN clone for themes and flows. Nothing here is
# a theme or a flow: the runtime client is new, and the SPA gets one more additive mapper, the same pattern as
# api-audience.tf. Rollback is agent_token_exchange = false (the backend's AGENT_TOKEN_EXCHANGE=off first).
#
# The admin console's "Standard Token Exchange" switch is the provider's own attribute standard_token_exchange_enabled
# (keycloak/keycloak >= 5.x; it writes the client attribute standard.token.exchange.enabled). The provider refuses that
# key inside extra_config, and the error stops the whole plan even with agent_token_exchange = false.
# UNVERIFIED against a live Keycloak (no apply has been run): that the client's access_token_lifespan is the lifespan
# of the exchanged token. The backend's checks do not depend on either being right: a wider or longer
# token is refused, never used.

locals {
  agent_runtime_client_id = "tplan-agent-runtime"
}

resource "keycloak_openid_client" "agent_runtime" {
  count = var.agent_token_exchange ? 1 : 0

  realm_id  = keycloak_realm.japan_trip.id
  client_id = local.agent_runtime_client_id
  name      = "TPlan planner agent runtime (token exchange)"
  enabled   = true

  access_type                  = "CONFIDENTIAL"
  client_authenticator_type    = "client-secret"
  standard_flow_enabled        = false
  implicit_flow_enabled        = false
  direct_access_grants_enabled = false
  service_accounts_enabled     = false
  full_scope_allowed           = false

  # The ficha's 5 minutes; the backend refuses anything over 10.
  access_token_lifespan = "300"

  standard_token_exchange_enabled = true

  lifecycle {
    precondition {
      condition     = var.api_scopes
      error_message = "agent_token_exchange = true needs api_scopes = true: the runtime client may only ask for the tplan:read client scope."
    }
  }
}

# Authoritative lists on a new client. `basic` carries `sub` (Keycloak 25 and later); nothing else by default, so the
# exchanged token holds only what the backend asks for.
resource "keycloak_openid_client_default_scopes" "agent_runtime" {
  count = var.agent_token_exchange ? 1 : 0

  realm_id       = keycloak_realm.japan_trip.id
  client_id      = keycloak_openid_client.agent_runtime[0].id
  default_scopes = ["basic"]
}

resource "keycloak_openid_client_optional_scopes" "agent_runtime" {
  count = var.agent_token_exchange ? 1 : 0

  realm_id        = keycloak_realm.japan_trip.id
  client_id       = keycloak_openid_client.agent_runtime[0].id
  optional_scopes = [keycloak_openid_client_scope.tplan["tplan:read"].name]
}

# The exchanged token names the resource server the agent acts on (AGENT_TOKEN_EXCHANGE_AUDIENCE, default japan-trip-api).
resource "keycloak_openid_audience_protocol_mapper" "agent_runtime_api_audience" {
  count = var.agent_token_exchange ? 1 : 0

  realm_id                 = keycloak_realm.japan_trip.id
  client_id                = keycloak_openid_client.agent_runtime[0].id
  name                     = "audience-api"
  included_client_audience = keycloak_openid_client.japan_trip_api.client_id
  add_to_id_token          = false
  add_to_access_token      = true
}

# The SPA's token must name the requester for standard token exchange v2 to accept it as subject token. Additive:
# the API checks that `aud` contains one of VALID_AUDIENCES, so one more entry changes nothing there.
resource "keycloak_openid_audience_protocol_mapper" "frontend_agent_audience" {
  count = var.agent_token_exchange && !var.frontend_dedicated_scope ? 1 : 0

  realm_id                 = keycloak_realm.japan_trip.id
  client_id                = keycloak_openid_client.japan_trip_frontend.id
  name                     = "audience-agent-runtime"
  included_client_audience = keycloak_openid_client.agent_runtime[0].client_id
  add_to_id_token          = false
  add_to_access_token      = true
}

resource "keycloak_openid_audience_protocol_mapper" "frontend_scope_agent_audience" {
  count = var.agent_token_exchange && var.frontend_dedicated_scope ? 1 : 0

  realm_id                   = keycloak_realm.japan_trip.id
  client_scope_id            = keycloak_openid_client_scope.frontend[0].id
  name                       = "audience-agent-runtime"
  included_client_audience   = keycloak_openid_client.agent_runtime[0].client_id
  add_to_id_token            = false
  add_to_access_token        = true
  add_to_token_introspection = true
}

output "agent_runtime_client_secret" {
  value     = one(keycloak_openid_client.agent_runtime[*].client_secret)
  sensitive = true
}
