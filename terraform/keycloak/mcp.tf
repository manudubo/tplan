# Roadmap ficha 09: Keycloak as the OAuth 2.1 authorization server of the remote TPlan MCP server
# (tools/mcp-tplan/http.mjs). PREPARED, NOT APPLIED: enable_mcp defaults to false, so a plan with the current tfvars
# creates nothing. Runbook: docs/security/mcp-remoto-runbook.md. Design: docs/design/mcp-oauth-keycloak.md.
#
# Versioning: nothing here edits an existing theme, flow, realm setting, client or scope; everything is new and
# behind one switch, so docs/practices/keycloak-theme-flow-versioning.md asks for no -vN clone (same reasoning as
# api-audience.tf). Rollback is enable_mcp = false (destroys exactly these resources).
#
# Two clients, one scope (MCP spec 2026-07-28, Authorization; Keycloak guide "Integrating with Model Context
# Protocol", approach without the experimental resource-indicators feature):
#   - tplan-mcp-client: the PUBLIC client that MCP clients (Claude on the web, desktop and mobile; Claude Code) use.
#     Pre-registered, authorization code with PKCE S256 only, consent screen, no direct grants, no implicit flow,
#     no service account, no optional scopes (so no offline_access). Its default scopes are `basic` (sub) and
#     tplan-mcp:read. The person types this client id in Claude's "add custom connector" dialog (no secret).
#     Registration: NO Dynamic Client Registration (deprecated by the spec, and anonymous DCR would open the realm to
#     clients nobody reviewed); Client ID Metadata Documents when Keycloak's `cimd` feature leaves experimental.
#   - the MCP server itself, a CONFIDENTIAL client whose client_id IS the canonical resource URL
#     (var.mcp_resource_url). Two reasons: (1) the audience mapper below then puts exactly that URL in `aud`, which is
#     what the MCP server checks (RFC 8707) and what the protected resource metadata says; (2) Keycloak Standard Token
#     Exchange (V2) only lets a client exchange a token whose aud names it, so the MCP server can exchange the user's
#     MCP token for an API token (audience japan-trip-api, scope tplan:read) and never forward the user's token.
#     No browser flow, no direct grants, no service account: it can only exchange.
#   - tplan-mcp:read: the scope a client needs to call the read tools; its audience mapper binds the token to the MCP
#     server. It is a different scope from the API's tplan:read on purpose: an MCP token is useless against the API and
#     an API token is useless against the MCP server.
#
# UNVERIFIED against a real Keycloak 26.8.1 (no Keycloak and no terraform binary where this was written):
#   - the client attribute name resource_url (extra_config). Standard Token Exchange is the provider's own attribute
#     standard_token_exchange_enabled: the provider refuses its key inside extra_config;
#   - that Standard Token Exchange accepts the audience japan-trip-api from the client-level audience mapper and grants
#     the optional scope tplan:read on the exchanged token;
#   - that a client_id with "https://" in it round-trips through the provider unchanged.
# The runbook checks each one with curl before the MCP server is exposed.

locals {
  mcp_on           = var.enable_mcp
  mcp_read_scope   = "tplan-mcp:read"
  mcp_client_id    = "tplan-mcp-client"
  mcp_resource_url = trimsuffix(var.mcp_resource_url, "/")
}

resource "keycloak_openid_client_scope" "tplan_mcp_read" {
  count = local.mcp_on ? 1 : 0

  realm_id               = keycloak_realm.japan_trip.id
  name                   = local.mcp_read_scope
  description            = "Read your TPlan trips from an MCP client (Claude or another assistant)"
  consent_screen_text    = "Leer tus viajes de TPlan desde un asistente (Claude u otro cliente MCP)"
  include_in_token_scope = true
}

# The MCP server as a confidential client: client_id = canonical resource URL (see the header).
resource "keycloak_openid_client" "tplan_mcp_resource" {
  count = local.mcp_on ? 1 : 0

  realm_id  = keycloak_realm.japan_trip.id
  client_id = local.mcp_resource_url
  name      = "TPlan MCP server"
  enabled   = true

  access_type                  = "CONFIDENTIAL"
  client_authenticator_type    = "client-secret"
  standard_flow_enabled        = false
  implicit_flow_enabled        = false
  direct_access_grants_enabled = false
  service_accounts_enabled     = false
  full_scope_allowed           = false
  access_token_lifespan        = "300"

  # Standard Token Exchange (V2, Keycloak 26.2+): this client may exchange tokens whose aud names it.
  standard_token_exchange_enabled = true

  extra_config = {
    # Only read by the experimental `resource-indicators` feature; ignored without it. (unverified name)
    "resource_url" = local.mcp_resource_url
  }

  lifecycle {
    precondition {
      condition     = can(regex("^https://[^/?#@ ]+(/[^?# ]*)?$", local.mcp_resource_url)) || (!local.production && can(regex("^http://(localhost|127\\.0\\.0\\.1)(:[0-9]+)?(/[^?# ]*)?$", local.mcp_resource_url)))
      error_message = "enable_mcp = true needs mcp_resource_url: the canonical https URL of the MCP endpoint, no query, fragment or credentials (http only on localhost outside production). It must equal TPLAN_MCP_RESOURCE of the server."
    }
    precondition {
      condition     = var.api_scopes
      error_message = "enable_mcp = true needs api_scopes = true: the MCP server exchanges the user's token for an API token with the scope tplan:read (api-audience.tf)."
    }
  }
}

# Tokens issued to the MCP server (only exchanged ones: it has no other grant) are for the API.
resource "keycloak_openid_audience_protocol_mapper" "tplan_mcp_resource_api_audience" {
  count = local.mcp_on ? 1 : 0

  realm_id                 = keycloak_realm.japan_trip.id
  client_id                = keycloak_openid_client.tplan_mcp_resource[0].id
  name                     = "audience-api"
  included_client_audience = keycloak_openid_client.japan_trip_api.client_id
  add_to_id_token          = false
  add_to_access_token      = true
}

# What the MCP server may ask for in an exchange: tplan:read and nothing else (authoritative lists). The default
# scopes give the exchanged token the same identity claims the SPA's token has (sub, email, name), because the API
# provisions and refreshes the user row from them (backend/src/middleware/user.ts); they reach only the API.
resource "keycloak_openid_client_default_scopes" "tplan_mcp_resource" {
  count = local.mcp_on ? 1 : 0

  realm_id       = keycloak_realm.japan_trip.id
  client_id      = keycloak_openid_client.tplan_mcp_resource[0].id
  default_scopes = ["basic", "email", "profile"]
}

resource "keycloak_openid_client_optional_scopes" "tplan_mcp_resource" {
  count = local.mcp_on ? 1 : 0

  realm_id        = keycloak_realm.japan_trip.id
  client_id       = keycloak_openid_client.tplan_mcp_resource[0].id
  # By name, not by reference: with api_scopes = false the scope does not exist and the precondition on the client
  # above is what stops the plan, with a message that says why.
  optional_scopes = ["tplan:read"]
  depends_on      = [keycloak_openid_client_scope.tplan]
}

# Binds every token that carries tplan-mcp:read to the MCP server: aud = the resource URL (= the client id above).
resource "keycloak_openid_audience_protocol_mapper" "tplan_mcp_read_audience" {
  count = local.mcp_on ? 1 : 0

  realm_id                   = keycloak_realm.japan_trip.id
  client_scope_id            = keycloak_openid_client_scope.tplan_mcp_read[0].id
  name                       = "audience-tplan-mcp"
  included_client_audience   = keycloak_openid_client.tplan_mcp_resource[0].client_id
  add_to_id_token            = false
  add_to_access_token        = true
  add_to_token_introspection = true
}

# The client MCP clients use: public, authorization code + PKCE S256, consent.
resource "keycloak_openid_client" "tplan_mcp_client" {
  count = local.mcp_on ? 1 : 0

  realm_id  = keycloak_realm.japan_trip.id
  client_id = local.mcp_client_id
  name      = "TPlan para asistentes (MCP)"
  enabled   = true

  access_type                  = "PUBLIC"
  standard_flow_enabled        = true
  implicit_flow_enabled        = false
  direct_access_grants_enabled = false
  service_accounts_enabled     = false
  pkce_code_challenge_method   = "S256"
  consent_required             = true
  full_scope_allowed           = false
  access_token_lifespan        = "300"
  # Server-side callbacks and loopback redirects (RFC 8252); no browser JavaScript calls the token endpoint.
  valid_redirect_uris = var.mcp_redirect_uris
  web_origins         = []
}

resource "keycloak_openid_client_default_scopes" "tplan_mcp_client" {
  count = local.mcp_on ? 1 : 0

  realm_id       = keycloak_realm.japan_trip.id
  client_id      = keycloak_openid_client.tplan_mcp_client[0].id
  default_scopes = ["basic", keycloak_openid_client_scope.tplan_mcp_read[0].name]
}

# Authoritative and empty: no offline_access, address, phone, organization or microprofile-jwt (as for the SPA).
resource "keycloak_openid_client_optional_scopes" "tplan_mcp_client" {
  count = local.mcp_on ? 1 : 0

  realm_id        = keycloak_realm.japan_trip.id
  client_id       = keycloak_openid_client.tplan_mcp_client[0].id
  optional_scopes = []
}
