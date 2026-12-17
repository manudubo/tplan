# Roadmap ficha 05: the agent runtime client for token exchange, behind agent_token_exchange (default false).
# Written, not yet run here (no terraform binary on the agent machine):
#
#   terraform -chdir=terraform/keycloak test -filter=tests/agent-token-exchange.tftest.hcl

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
    condition     = length(keycloak_openid_client.agent_runtime) == 0 && length(keycloak_openid_audience_protocol_mapper.frontend_agent_audience) == 0 && length(keycloak_openid_audience_protocol_mapper.frontend_scope_agent_audience) == 0
    error_message = "nothing of the token exchange may exist until agent_token_exchange = true"
  }
}

run "needs_the_tplan_scopes" {
  command = plan
  variables {
    agent_token_exchange = true
  }
  expect_failures = [keycloak_openid_client.agent_runtime]
}

run "runtime_client_is_exchange_only" {
  command = plan
  variables {
    api_scopes           = true
    agent_token_exchange = true
  }

  assert {
    condition     = keycloak_openid_client.agent_runtime[0].client_id == "tplan-agent-runtime" && keycloak_openid_client.agent_runtime[0].access_type == "CONFIDENTIAL"
    error_message = "the requester is the confidential client tplan-agent-runtime"
  }
  assert {
    condition     = !keycloak_openid_client.agent_runtime[0].standard_flow_enabled && !keycloak_openid_client.agent_runtime[0].direct_access_grants_enabled && !keycloak_openid_client.agent_runtime[0].service_accounts_enabled && !keycloak_openid_client.agent_runtime[0].implicit_flow_enabled
    error_message = "the runtime client has no flow of its own: it only exchanges"
  }
  assert {
    condition     = keycloak_openid_client.agent_runtime[0].extra_config["standard.token.exchange.enabled"] == "true"
    error_message = "standard token exchange must be on for the runtime client"
  }
  assert {
    condition     = keycloak_openid_client.agent_runtime[0].full_scope_allowed == false && keycloak_openid_client.agent_runtime[0].access_token_lifespan == "300"
    error_message = "no realm roles in the token, 5 minutes"
  }
  assert {
    condition     = keycloak_openid_client_optional_scopes.agent_runtime[0].optional_scopes == tolist(["tplan:read"]) && keycloak_openid_client_default_scopes.agent_runtime[0].default_scopes == tolist(["basic"])
    error_message = "the runtime client may ask for tplan:read and nothing else"
  }
  assert {
    condition     = keycloak_openid_audience_protocol_mapper.frontend_agent_audience[0].included_client_audience == "tplan-agent-runtime" && keycloak_openid_audience_protocol_mapper.frontend_agent_audience[0].add_to_id_token == false
    error_message = "the SPA access token (not the ID token) names the requester"
  }
  assert {
    condition     = keycloak_openid_audience_protocol_mapper.agent_runtime_api_audience[0].included_client_audience == "japan-trip-api"
    error_message = "the exchanged token names the API"
  }
  assert {
    condition     = keycloak_openid_audience_protocol_mapper.audience.included_client_audience == "japan-trip-frontend"
    error_message = "the SPA keeps its own audience"
  }
}

run "dedicated_scope_carries_the_mapper" {
  command = plan
  variables {
    api_scopes               = true
    agent_token_exchange     = true
    frontend_dedicated_scope = true
  }

  assert {
    condition     = length(keycloak_openid_audience_protocol_mapper.frontend_agent_audience) == 0 && length(keycloak_openid_audience_protocol_mapper.frontend_scope_agent_audience) == 1
    error_message = "with the dedicated scope, the requester audience lives on the scope, like api-audience.tf"
  }
}
