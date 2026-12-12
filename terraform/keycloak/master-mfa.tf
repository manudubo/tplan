# MASTER-MFA-01 (audit 2026-12-12, A3): a second factor REQUIRED for every admin console sign-in.
# Prepared, never applied by an agent. Runbook, break-glass and rollback: docs/security/mfa-master-realm.md.
# Tests (mock provider): tests/master-mfa.tftest.hcl.
#
# Versioning (docs/practices/keycloak-theme-flow-versioning.md): this is a CLONE of master-browser-passkey
# (master-passkeys.tf, v1, left untouched) named master-browser-passkey-v2, with every sub-flow suffixed -v2.
# Two switches, both off by default, so the plan does not change until the owner opts in:
#   master_mfa_flow_enabled      creates the v2 objects (unbound: nobody signs in through them yet)
#   master_browser_flow_version  the ONE pointer the master browser binding reads: "v1" (default) or "v2"
# Rollback = master_browser_flow_version back to "v1" and apply; the v2 objects stay as evidence.
# Both need master_passkeys_enabled (the master realm is only managed, imported, when that is on).
#
# v2 credential step (one REQUIRED subflow, two ALTERNATIVE branches):
#   1. passkey  : webauthn-authenticator-passwordless, guarded by conditional-user-configured (as in v1).
#                 A passkey with user verification REQUIRED (the master passwordless policy) is already two
#                 factors: the device and its PIN or biometric. This is the "WebAuthn" way.
#   2. password + OTP: auth-password-form REQUIRED then auth-otp-form REQUIRED, NOT inside a conditional
#                 subflow on purpose. conditional-user-configured is true only when every execution of its
#                 subflow is configured, so wrapping the OTP form in it would SKIP the OTP for exactly the
#                 users who have none: a silent bypass. A REQUIRED OTP form instead makes Keycloak queue the
#                 "Configure OTP" required action for a user without one, right after the password, so every
#                 password sign-in ends with a TOTP code. The password stays REQUIRED (unconditional) so the
#                 OTP setup is never reachable without the password.
# There is no branch with the password alone: that is the change.
#
# Not touched, on purpose: the DIRECT GRANT flow. keycloak-apply.sh, backup.sh, status.sh, add-user.sh and kcadm.sh
# sign in with client admin-cli and grant_type=password, which never runs the browser flow; that is the break-glass
# path. Keycloak's stock master direct grant flow has a CONDITIONAL OTP: never give the bootstrap `admin` account an
# OTP credential, or every script needs a code (the runbook checks it).
#
# Not verified against a real Keycloak (needs 26.8.1): that the REQUIRED OTP form queues Configure OTP for a user
# without one (documented Keycloak behaviour), and the Try another way list. The runbook tests it in a private
# window with the console tab open and kcadm.sh ready.

locals {
  master_mfa_flow_enabled = local.master_passkeys_enabled && var.master_mfa_flow_enabled
  # The pointer. Only this value decides which browser flow the master realm uses.
  master_active_browser_flow = var.master_browser_flow_version == "v2" ? "master-browser-passkey-v2" : "master-browser-passkey"
}

resource "keycloak_authentication_flow" "master_browser_mfa_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id    = keycloak_realm.master["master"].id
  alias       = "master-browser-passkey-v2"
  description = "Master browser flow v2: username, then a passkey, or the password AND an OTP code (MASTER-MFA-01)"
  provider_id = "basic-flow"
}

resource "keycloak_authentication_execution" "master_cookie_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_flow.master_browser_mfa_v2[0].alias
  authenticator     = "auth-cookie"
  requirement       = "ALTERNATIVE"
  priority          = 10
}

resource "keycloak_authentication_subflow" "master_forms_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  alias             = "master-passkey-forms-v2"
  description       = "Username, then a passkey or the password plus an OTP code"
  parent_flow_alias = keycloak_authentication_flow.master_browser_mfa_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "ALTERNATIVE"
  priority          = 20
}

resource "keycloak_authentication_execution" "master_username_form_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_subflow.master_forms_v2[0].alias
  authenticator     = "auth-username-form"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_subflow" "master_credential_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  alias             = "master-passkey-or-password-otp-v2"
  description       = "Credential step: a passkey, or the password and an OTP code; one branch must succeed"
  parent_flow_alias = keycloak_authentication_subflow.master_forms_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "REQUIRED"
  priority          = 20

  depends_on = [keycloak_authentication_execution.master_username_form_v2]
}

resource "keycloak_authentication_subflow" "master_passkey_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  alias             = "master-passkey-v2"
  description       = "Passkey branch: empty (fails) for users without a registered passkey"
  parent_flow_alias = keycloak_authentication_subflow.master_credential_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "ALTERNATIVE"
  priority          = 10
}

resource "keycloak_authentication_subflow" "master_passkey_if_configured_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  alias             = "master-passkey-if-configured-v2"
  description       = "Runs WebAuthn passwordless only when the user already has a passkey"
  parent_flow_alias = keycloak_authentication_subflow.master_passkey_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "CONDITIONAL"
  priority          = 10
}

resource "keycloak_authentication_execution" "master_webauthn_passwordless_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_subflow.master_passkey_if_configured_v2[0].alias
  authenticator     = "webauthn-authenticator-passwordless"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_execution" "master_passkey_condition_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_subflow.master_passkey_if_configured_v2[0].alias
  authenticator     = "conditional-user-configured"
  requirement       = "REQUIRED"
  priority          = 20

  depends_on = [keycloak_authentication_execution.master_webauthn_passwordless_v2]
}

resource "keycloak_authentication_subflow" "master_password_otp_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  alias             = "master-password-otp-v2"
  description       = "Password branch: the password AND an OTP code, both required (no conditional on purpose)"
  parent_flow_alias = keycloak_authentication_subflow.master_credential_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "ALTERNATIVE"
  priority          = 20

  depends_on = [keycloak_authentication_subflow.master_passkey_v2]
}

resource "keycloak_authentication_execution" "master_password_form_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_subflow.master_password_otp_v2[0].alias
  authenticator     = "auth-password-form"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_execution" "master_otp_form_v2" {
  count = local.master_mfa_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_subflow.master_password_otp_v2[0].alias
  authenticator     = "auth-otp-form"
  requirement       = "REQUIRED"
  priority          = 20

  depends_on = [keycloak_authentication_execution.master_password_form_v2]
}
