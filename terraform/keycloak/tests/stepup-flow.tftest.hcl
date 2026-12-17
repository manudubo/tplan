# Roadmap 03: browser flow v2 with Level of Authentication (stepup-flow.tf), cloned flow plus one pointer.
# Offline against a mocked provider. Written, not run here (no terraform on the machine that wrote it):
#
#   terraform -chdir=terraform/keycloak init -lockfile=readonly
#   terraform -chdir=terraform/keycloak test -filter=tests/stepup-flow.tftest.hcl
#
# What a mock cannot prove (needs a real Keycloak 26.8.1, docs/security/stepup-acr-runbook.md): that a plain sign-in on
# v2 still runs level 1 only, that acr_values=2 asks the passkey once, the LoA config key names, and the acr claim.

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

run "off_by_default_v1_bound_no_v2_object_no_acr_map" {
  command = plan

  assert {
    condition = alltrue([
      length(keycloak_authentication_flow.browser_passkey_v2) == 0,
      length(keycloak_authentication_subflow.loa2_v2) == 0,
      length(keycloak_authentication_execution_config.loa2_condition_v2) == 0,
      keycloak_authentication_bindings.browser_flow.browser_flow == "browser-passkey",
      !contains(keys(keycloak_realm.japan_trip.attributes), "acr.loa.map"),
    ])
    error_message = "defaults: no v2 object, the binding still points at browser-passkey, no acr.loa.map"
  }
}

run "clone_exists_but_pointer_stays_on_v1" {
  command = plan
  variables {
    stepup_flow_enabled = true
  }

  assert {
    condition = alltrue([
      keycloak_authentication_flow.browser_passkey_v2[0].alias == "browser-passkey-v2",
      keycloak_authentication_flow.browser_passkey.alias == "browser-passkey",
      keycloak_authentication_bindings.browser_flow.browser_flow == "browser-passkey",
      !contains(keys(keycloak_realm.japan_trip.attributes), "acr.loa.map"),
    ])
    error_message = "creating the clone must not move the pointer nor set acr.loa.map; v1 stays untouched"
  }
  assert {
    condition = alltrue([
      keycloak_authentication_subflow.passkey_forms_v2[0].alias == "passkey-forms-v2",
      keycloak_authentication_subflow.loa1_v2[0].alias == "loa1-v2",
      keycloak_authentication_subflow.credential_v2[0].alias == "passkey-or-password-v2",
      keycloak_authentication_subflow.loa2_v2[0].alias == "loa2-v2",
      keycloak_authentication_subflow.stepup_passkey_v2[0].alias == "stepup-passkey-v2",
      keycloak_authentication_subflow.loa1_v2[0].requirement == "CONDITIONAL",
      keycloak_authentication_subflow.loa2_v2[0].requirement == "CONDITIONAL",
    ])
    error_message = "every v2 sub-flow carries the -v2 suffix and both levels are CONDITIONAL"
  }
  assert {
    condition = alltrue([
      keycloak_authentication_execution_config.loa1_condition_v2[0].config["loa-condition-level"] == "1",
      keycloak_authentication_execution_config.loa2_condition_v2[0].config["loa-condition-level"] == "2",
      keycloak_authentication_execution_config.loa2_condition_v2[0].config["loa-max-age"] == "0",
      keycloak_authentication_execution_config.stepup_not_used_v2[0].config["included"] == "false",
      keycloak_authentication_execution.stepup_webauthn_v2[0].authenticator == "webauthn-authenticator-passwordless",
      keycloak_authentication_execution.stepup_webauthn_v2[0].priority < keycloak_authentication_execution.stepup_configured_v2[0].priority,
    ])
    error_message = "level 1 and 2 conditions, level 2 asked every time, passkey first and only when not used yet"
  }
}

run "pointer_v2_binds_the_clone_and_sets_acr_loa_map" {
  command = plan
  variables {
    stepup_flow_enabled  = true
    browser_flow_version = "v2"
  }

  assert {
    condition     = keycloak_authentication_bindings.browser_flow.browser_flow == "browser-passkey-v2"
    error_message = "browser_flow_version = v2 binds browser-passkey-v2"
  }
  assert {
    condition     = jsondecode(keycloak_realm.japan_trip.attributes["acr.loa.map"]) == { password = "1", passkey = "2" }
    error_message = "with the pointer on v2 the realm maps password to 1 and passkey to 2"
  }
}

run "pointer_v2_without_the_clone_is_refused" {
  command = plan
  variables {
    browser_flow_version = "v2"
  }
  expect_failures = [keycloak_authentication_bindings.browser_flow]
}

run "pointer_rejects_other_values" {
  command = plan
  variables {
    stepup_flow_enabled  = true
    browser_flow_version = "v3"
  }
  expect_failures = [var.browser_flow_version]
}
