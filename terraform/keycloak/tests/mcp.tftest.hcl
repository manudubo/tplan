# Roadmap ficha 09: the Keycloak side of the remote MCP server is behind enable_mcp (default false).
#
#   terraform -chdir=terraform/keycloak test -filter=tests/mcp.tftest.hcl

mock_provider "keycloak" {}

variables {
  profile        = "production"
  kc_url         = "http://127.0.0.1:28081/auth"
  kc_admin_pass  = "not-a-real-password"
  ssl_required   = "all"
  webauthn_rp_id = "box.tail1234.ts.net"
  smtp_host      = "smtp.gmail.com"
  smtp_from      = "owner@gmail.com"
  smtp_port      = 587
  smtp_starttls  = true
  smtp_user      = "owner@gmail.com"
  smtp_password  = "not-a-real-app-password"
}

run "off_by_default" {
  command = plan

  assert {
    condition = (length(keycloak_openid_client.tplan_mcp_client) + length(keycloak_openid_client.tplan_mcp_resource)
      + length(keycloak_openid_client_scope.tplan_mcp_read) + length(keycloak_openid_audience_protocol_mapper.tplan_mcp_read_audience)) == 0
    error_message = "nothing of the MCP server may exist until enable_mcp = true"
  }
}

run "on" {
  command = plan
  variables {
    enable_mcp       = true
    api_scopes       = true
    mcp_resource_url = "https://api.example.test/mcp/"
  }

  assert {
    condition     = keycloak_openid_client.tplan_mcp_client[0].access_type == "PUBLIC" && keycloak_openid_client.tplan_mcp_client[0].pkce_code_challenge_method == "S256"
    error_message = "MCP clients use a public client with PKCE S256"
  }
  assert {
    condition = (keycloak_openid_client.tplan_mcp_client[0].standard_flow_enabled && !keycloak_openid_client.tplan_mcp_client[0].implicit_flow_enabled
      && !keycloak_openid_client.tplan_mcp_client[0].direct_access_grants_enabled && !keycloak_openid_client.tplan_mcp_client[0].service_accounts_enabled)
    error_message = "authorization code only: no implicit flow, no password grant, no service account"
  }
  assert {
    condition     = keycloak_openid_client.tplan_mcp_client[0].consent_required && !keycloak_openid_client.tplan_mcp_client[0].full_scope_allowed
    error_message = "the person consents, and the token carries no realm roles"
  }
  assert {
    condition     = contains(keycloak_openid_client.tplan_mcp_client[0].valid_redirect_uris, "https://claude.ai/api/mcp/auth_callback") && !contains(keycloak_openid_client.tplan_mcp_client[0].valid_redirect_uris, "*")
    error_message = "Claude's callback is registered and there is no wildcard redirect"
  }
  assert {
    condition     = keycloak_openid_client_default_scopes.tplan_mcp_client[0].default_scopes == tolist(["basic", "tplan-mcp:read"]) && length(keycloak_openid_client_optional_scopes.tplan_mcp_client[0].optional_scopes) == 0
    error_message = "the MCP client gets sub and tplan-mcp:read, and cannot ask for offline_access or anything else"
  }
  assert {
    condition     = keycloak_openid_client.tplan_mcp_resource[0].client_id == "https://api.example.test/mcp"
    error_message = "the MCP server's client id is the canonical resource URL, without the trailing slash"
  }
  assert {
    condition     = keycloak_openid_audience_protocol_mapper.tplan_mcp_read_audience[0].included_client_audience == "https://api.example.test/mcp" && keycloak_openid_audience_protocol_mapper.tplan_mcp_read_audience[0].add_to_access_token && !keycloak_openid_audience_protocol_mapper.tplan_mcp_read_audience[0].add_to_id_token
    error_message = "tplan-mcp:read binds the access token to the MCP resource (RFC 8707), not the ID token"
  }
  assert {
    condition = (keycloak_openid_client.tplan_mcp_resource[0].access_type == "CONFIDENTIAL" && !keycloak_openid_client.tplan_mcp_resource[0].standard_flow_enabled
      && !keycloak_openid_client.tplan_mcp_resource[0].direct_access_grants_enabled && !keycloak_openid_client.tplan_mcp_resource[0].service_accounts_enabled
    && keycloak_openid_client.tplan_mcp_resource[0].extra_config["standard.token.exchange.enabled"] == "true")
    error_message = "the MCP server's client can only exchange tokens"
  }
  assert {
    condition     = keycloak_openid_client_optional_scopes.tplan_mcp_resource[0].optional_scopes == tolist(["tplan:read"]) && keycloak_openid_audience_protocol_mapper.tplan_mcp_resource_api_audience[0].included_client_audience == "japan-trip-api"
    error_message = "an exchanged token is for the API with tplan:read at most"
  }
  assert {
    condition     = keycloak_openid_client_default_scopes.tplan_mcp_resource[0].default_scopes == tolist(["basic", "email", "profile"])
    error_message = "the exchanged token carries sub, email and name, which the API provisions the user row from"
  }
  assert {
    condition     = length(keycloak_openid_client_optional_scopes.japan_trip_frontend.optional_scopes) == 0
    error_message = "the SPA still cannot request any extra scope, tplan-mcp:read included"
  }
}

run "needs_the_api_scopes" {
  command = plan
  variables {
    enable_mcp       = true
    mcp_resource_url = "https://api.example.test/mcp"
  }
  expect_failures = [keycloak_openid_client.tplan_mcp_resource]
}

run "needs_an_https_resource_in_production" {
  command = plan
  variables {
    enable_mcp       = true
    api_scopes       = true
    mcp_resource_url = "http://api.example.test/mcp"
  }
  expect_failures = [keycloak_openid_client.tplan_mcp_resource]
}
