# IDP-03 / AI-10: the api audience and the tplan scopes are prepared behind switches that default to false.
#
#   terraform -chdir=terraform/keycloak test -filter=tests/api-audience.tftest.hcl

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
    condition     = length(keycloak_openid_audience_protocol_mapper.api_audience) == 0 && length(keycloak_openid_audience_protocol_mapper.frontend_scope_api_audience) == 0
    error_message = "the api audience must not change anything until api_audience = true"
  }
  assert {
    condition     = length(keycloak_openid_client_scope.tplan) == 0
    error_message = "the tplan scopes must not exist until api_scopes = true"
  }
}

run "api_audience_on_the_client" {
  command = plan
  variables {
    api_audience = true
  }

  assert {
    condition     = keycloak_openid_audience_protocol_mapper.api_audience[0].included_client_audience == "japan-trip-api"
    error_message = "the access token must name the resource server japan-trip-api"
  }
  assert {
    condition     = keycloak_openid_audience_protocol_mapper.api_audience[0].add_to_id_token == false
    error_message = "the ID token must not carry the API audience"
  }
  assert {
    condition     = keycloak_openid_audience_protocol_mapper.audience.included_client_audience == "japan-trip-frontend"
    error_message = "step 1 keeps the old audience so tokens already issued stay valid"
  }
}

run "api_scopes_attached_to_nobody" {
  command = plan
  variables {
    api_scopes = true
  }

  assert {
    condition     = toset(keys(keycloak_openid_client_scope.tplan)) == toset(["tplan:read", "tplan:write", "tplan:account"])
    error_message = "the three tplan scopes must exist"
  }
  assert {
    condition     = length(keycloak_openid_client_optional_scopes.japan_trip_frontend.optional_scopes) == 0
    error_message = "the SPA must not be able to request the tplan scopes"
  }
}
