# MASTER-MFA-01: second factor required for the admin console, cloned flow v2 plus one pointer.
# Offline against a mocked provider:
#
#   terraform -chdir=terraform/keycloak init -lockfile=readonly
#   terraform -chdir=terraform/keycloak test -filter=tests/master-mfa.tftest.hcl
#
# What a mock cannot prove (needs a real Keycloak 26.8.1, docs/security/mfa-master-realm.md): that the REQUIRED
# OTP form queues "Configure OTP" for an admin without one, and that the bootstrap admin's direct grant still works.

mock_provider "keycloak" {}

override_resource {
  target = keycloak_realm.master
  values = {
    id = "master"
  }
}

variables {
  profile                 = "production"
  kc_url                  = "http://127.0.0.1:28081/auth"
  kc_admin_pass           = "not-a-real-password"
  ssl_required            = "all"
  webauthn_rp_id          = "box.tail1234.ts.net"
  smtp_host               = "smtp.gmail.com"
  smtp_from               = "owner@gmail.com"
  smtp_port               = 587
  smtp_starttls           = true
  smtp_user               = "owner@gmail.com"
  smtp_password           = "not-a-real-app-password"
  master_passkeys_enabled = true
}

run "off_by_default_v1_stays_bound_and_no_v2_object_exists" {
  command = plan

  assert {
    condition = alltrue([
      length(keycloak_authentication_flow.master_browser_mfa_v2) == 0,
      length(keycloak_authentication_execution.master_otp_form_v2) == 0,
      keycloak_authentication_bindings.master_browser_flow[0].browser_flow == "master-browser-passkey",
    ])
    error_message = "defaults: no v2 object, the master browser binding still points at v1"
  }
}

run "mfa_flow_without_master_passkeys_creates_nothing" {
  command = plan
  variables {
    master_passkeys_enabled = false
    master_mfa_flow_enabled = true
  }

  assert {
    condition     = length(keycloak_authentication_flow.master_browser_mfa_v2) == 0 && length(keycloak_authentication_bindings.master_browser_flow) == 0
    error_message = "the master realm is managed only with master_passkeys_enabled (keycloak-apply.sh refuses this combination)"
  }
}

run "clone_exists_but_pointer_stays_on_v1" {
  command = plan
  variables {
    master_mfa_flow_enabled = true
  }

  assert {
    condition = alltrue([
      keycloak_authentication_flow.master_browser_mfa_v2[0].alias == "master-browser-passkey-v2",
      keycloak_authentication_flow.master_browser_passkey[0].alias == "master-browser-passkey",
      keycloak_authentication_bindings.master_browser_flow[0].browser_flow == "master-browser-passkey",
    ])
    error_message = "creating the clone must not move the pointer; v1 stays untouched"
  }
  assert {
    condition = alltrue([
      keycloak_authentication_subflow.master_forms_v2[0].alias == "master-passkey-forms-v2",
      keycloak_authentication_subflow.master_credential_v2[0].alias == "master-passkey-or-password-otp-v2",
      keycloak_authentication_subflow.master_passkey_v2[0].alias == "master-passkey-v2",
      keycloak_authentication_subflow.master_passkey_if_configured_v2[0].alias == "master-passkey-if-configured-v2",
      keycloak_authentication_subflow.master_password_otp_v2[0].alias == "master-password-otp-v2",
    ])
    error_message = "every sub-flow of the clone carries the -v2 suffix (aliases are unique per realm)"
  }
  # The second factor: the password branch requires the password AND the OTP form, outside any CONDITIONAL
  # subflow (a conditional-user-configured guard would skip the OTP for users who have none).
  assert {
    condition = alltrue([
      keycloak_authentication_subflow.master_credential_v2[0].requirement == "REQUIRED",
      keycloak_authentication_subflow.master_passkey_v2[0].requirement == "ALTERNATIVE",
      keycloak_authentication_subflow.master_password_otp_v2[0].requirement == "ALTERNATIVE",
      keycloak_authentication_subflow.master_password_otp_v2[0].provider_id == "basic-flow",
      keycloak_authentication_execution.master_password_form_v2[0].authenticator == "auth-password-form",
      keycloak_authentication_execution.master_password_form_v2[0].requirement == "REQUIRED",
      keycloak_authentication_execution.master_otp_form_v2[0].authenticator == "auth-otp-form",
      keycloak_authentication_execution.master_otp_form_v2[0].requirement == "REQUIRED",
      keycloak_authentication_execution.master_otp_form_v2[0].parent_flow_alias == "master-password-otp-v2",
      keycloak_authentication_execution.master_password_form_v2[0].priority < keycloak_authentication_execution.master_otp_form_v2[0].priority,
    ])
    error_message = "v2 password branch: password then OTP, both REQUIRED, never inside a conditional subflow"
  }
  assert {
    condition = alltrue([
      keycloak_authentication_subflow.master_passkey_if_configured_v2[0].requirement == "CONDITIONAL",
      keycloak_authentication_execution.master_webauthn_passwordless_v2[0].authenticator == "webauthn-authenticator-passwordless",
      keycloak_authentication_execution.master_passkey_condition_v2[0].authenticator == "conditional-user-configured",
      keycloak_authentication_execution.master_webauthn_passwordless_v2[0].priority < keycloak_authentication_execution.master_passkey_condition_v2[0].priority,
      keycloak_authentication_execution.master_cookie_v2[0].requirement == "ALTERNATIVE",
      keycloak_authentication_subflow.master_forms_v2[0].requirement == "ALTERNATIVE",
      keycloak_authentication_execution.master_username_form_v2[0].requirement == "REQUIRED",
    ])
    error_message = "v2 passkey branch and top level mirror v1"
  }
}

run "pointer_v2_binds_the_clone" {
  command = plan
  variables {
    master_mfa_flow_enabled     = true
    master_browser_flow_version = "v2"
  }

  assert {
    condition     = keycloak_authentication_bindings.master_browser_flow[0].browser_flow == "master-browser-passkey-v2"
    error_message = "v2 moves only the pointer to the clone"
  }
}

run "pointer_v2_without_the_clone_is_refused" {
  command = plan
  variables {
    master_browser_flow_version = "v2"
  }

  expect_failures = [keycloak_authentication_bindings.master_browser_flow]
}

run "unknown_version_is_refused" {
  command = plan
  variables {
    master_browser_flow_version = "v3"
  }

  expect_failures = [var.master_browser_flow_version]
}
