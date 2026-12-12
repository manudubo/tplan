# IDP-03 / AI-10: the account-client roles of the SPA's access token, v1 (client-level mapping, client-policies.tf) and the
# v2 clone (account-roles-v2.tf, view-profile alone). Both switches keep today's realm; the pointer moves only with the
# preconditions met, and no switch puts a role beyond manage-account and view-profile in the SPA's token.
#
#   terraform -chdir=terraform/keycloak test -filter=tests/account-roles-v2.tftest.hcl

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
    condition     = length(keycloak_openid_client_scope.frontend_account_v2) == 0 && length(keycloak_generic_role_mapper.frontend_account_v2) == 0
    error_message = "the v2 scope and its role mapping must not exist until frontend_account_scope_v2 = true"
  }
  assert {
    condition     = length(keycloak_generic_role_mapper.frontend_scope_account_role) == 0
    error_message = "with full scope on (the default) no account role is mapped"
  }
}

run "v1_is_what_full_scope_off_gives_today" {
  command = plan
  variables {
    frontend_dedicated_scope    = true
    frontend_full_scope_allowed = false
  }

  assert {
    condition     = toset(keys(keycloak_generic_role_mapper.frontend_scope_account_role)) == toset(["manage-account", "view-profile"])
    error_message = "v1 maps manage-account and view-profile on the SPA client, as the CI transition (scripts/ci/keycloak-flow.sh) expects"
  }
  assert {
    condition     = length(keycloak_openid_client_scope.frontend_account_v2) == 0 && length(keycloak_generic_role_mapper.frontend_account_v2) == 0
    error_message = "full scope off alone must not create the v2 scope"
  }
  assert {
    condition     = toset(keycloak_openid_client_default_scopes.japan_trip_frontend[0].default_scopes) == toset(["acr", "basic", "email", "profile", "roles", "web-origins", "japan-trip-frontend"])
    error_message = "the SPA's default scopes do not change with v1"
  }
}

run "v2_scope_created_but_not_pointed_at" {
  command = plan
  variables {
    frontend_dedicated_scope    = true
    frontend_full_scope_allowed = false
    frontend_account_scope_v2   = true
  }

  assert {
    condition     = keycloak_openid_client_scope.frontend_account_v2[0].name == "japan-trip-frontend-account-v2" && keycloak_openid_client_scope.frontend_account_v2[0].include_in_token_scope == false
    error_message = "the v2 scope is japan-trip-frontend-account-v2 and leaves the scope claim alone"
  }
  assert {
    condition     = toset(keys(keycloak_generic_role_mapper.frontend_account_v2)) == toset(["view-profile"])
    error_message = "the v2 scope maps view-profile and nothing else (no manage-account, no manage-account-links)"
  }
  assert {
    condition     = !contains(keycloak_openid_client_default_scopes.japan_trip_frontend[0].default_scopes, "japan-trip-frontend-account-v2")
    error_message = "creating the v2 scope must not attach it: the pointer is a separate step"
  }
  assert {
    condition     = toset(keys(keycloak_generic_role_mapper.frontend_scope_account_role)) == toset(["manage-account", "view-profile"])
    error_message = "v1 stays live until the pointer moves"
  }
}

run "pointer_on_v2" {
  command = plan
  variables {
    frontend_dedicated_scope    = true
    frontend_full_scope_allowed = false
    frontend_account_scope_v2   = true
    frontend_account_roles      = "v2"
  }

  assert {
    condition     = contains(keycloak_openid_client_default_scopes.japan_trip_frontend[0].default_scopes, "japan-trip-frontend-account-v2")
    error_message = "v2 attaches its scope to the SPA client's default scopes"
  }
  assert {
    condition     = length(keycloak_generic_role_mapper.frontend_scope_account_role) == 0
    error_message = "v2 removes the v1 mappings from the client (scope mappings add up: leaving them would keep manage-account)"
  }
  assert {
    condition     = toset(concat(keys(keycloak_generic_role_mapper.frontend_scope_account_role), keys(keycloak_generic_role_mapper.frontend_account_v2))) == toset(["view-profile"])
    error_message = "with v2 the SPA's token may carry account/view-profile and no other role"
  }
  assert {
    condition     = keycloak_openid_client.japan_trip_frontend.full_scope_allowed == false
    error_message = "v2 only narrows anything with full scope off"
  }
  assert {
    condition     = length(keycloak_openid_client_optional_scopes.japan_trip_frontend.optional_scopes) == 0
    error_message = "the v2 scope is a default scope of the SPA, never an optional one another request could add"
  }
}

run "rollback_to_v1_keeps_the_v2_scope" {
  command = plan
  variables {
    frontend_dedicated_scope    = true
    frontend_full_scope_allowed = false
    frontend_account_scope_v2   = true
    frontend_account_roles      = "v1"
  }

  assert {
    condition     = length(keycloak_openid_client_scope.frontend_account_v2) == 1 && toset(keys(keycloak_generic_role_mapper.frontend_scope_account_role)) == toset(["manage-account", "view-profile"])
    error_message = "rollback repoints to v1 and keeps the v2 scope as evidence (no destroy)"
  }
}

run "v2_needs_the_scope" {
  command = plan
  variables {
    frontend_dedicated_scope    = true
    frontend_full_scope_allowed = false
    frontend_account_roles      = "v2"
  }
  expect_failures = [keycloak_openid_client.japan_trip_frontend]
}

run "v2_needs_full_scope_off" {
  command = plan
  variables {
    frontend_dedicated_scope  = true
    frontend_account_scope_v2 = true
    frontend_account_roles    = "v2"
  }
  expect_failures = [keycloak_openid_client.japan_trip_frontend]
}

run "pointer_is_v1_or_v2" {
  command = plan
  variables {
    frontend_account_roles = "v3"
  }
  expect_failures = [var.frontend_account_roles]
}
