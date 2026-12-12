# IDP-03 / AI-10 (audit 2026-12-12). PREPARED, NOT APPLIED: both switches default to false, so a plan with the
# current tfvars changes nothing. The steps are in docs/security/api-audience-and-scopes.md.
#
# Today the access token's aud is japan-trip-frontend, the SPA's own client id (the same value the ID token
# carries). RFC 9068 section 3 and RFC 8707 want aud to name the resource server, which already exists here as the
# bearer-only client japan-trip-api. With api_audience = true the token carries both audiences; the backend accepts
# either (VALID_AUDIENCES is a list), and a later step removes japan-trip-frontend.

resource "keycloak_openid_audience_protocol_mapper" "api_audience" {
  count = var.api_audience && !var.frontend_dedicated_scope ? 1 : 0

  realm_id                 = keycloak_realm.japan_trip.id
  client_id                = keycloak_openid_client.japan_trip_frontend.id
  name                     = "audience-api"
  included_client_audience = keycloak_openid_client.japan_trip_api.client_id
  add_to_id_token          = false
  add_to_access_token      = true
}

resource "keycloak_openid_audience_protocol_mapper" "frontend_scope_api_audience" {
  count = var.api_audience && var.frontend_dedicated_scope ? 1 : 0

  realm_id                   = keycloak_realm.japan_trip.id
  client_scope_id            = keycloak_openid_client_scope.frontend[0].id
  name                       = "audience-api"
  included_client_audience   = keycloak_openid_client.japan_trip_api.client_id
  add_to_id_token            = false
  add_to_access_token        = true
  add_to_token_introspection = true
}

# Fine-grained scopes for a future non-first-party client (the read-only MCP server, an agent, an integration).
# The backend (backend/src/auth/scopes.ts) asks for them only from a client listed in ALLOWED_AZP but not in
# FULL_ACCESS_AZP; the SPA keeps full access and never requests them.
locals {
  tplan_scopes = var.api_scopes ? {
    "tplan:read"    = "Read the trips the user can see"
    "tplan:write"   = "Change the trips the user can edit"
    "tplan:account" = "Read or change the user's own account"
  } : {}
}

resource "keycloak_openid_client_scope" "tplan" {
  for_each = local.tplan_scopes

  realm_id               = keycloak_realm.japan_trip.id
  name                   = each.key
  description            = each.value
  include_in_token_scope = true
  consent_screen_text    = each.value
}
