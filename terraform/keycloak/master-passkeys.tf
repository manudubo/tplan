# MASTER-PASSKEY-01: opt-in passkey sign-in and registration for the MASTER realm (the admin console).
# Everything in this file is created only when var.master_passkeys_enabled is true; flows.tf (the
# japan-trip flows, parsed by tests/e2e/idp-config.spec.ts) is deliberately left alone.
# Tests: tests/master-passkeys.tftest.hcl. Runbook and rollback: docs/SELF-HOSTING.md.

# MASTER-PASSKEY-01: passkeys for the master realm (admin console). Opt-in (master_passkeys_enabled).
#
# The provider has no stand-alone resource for the WebAuthn policy: it is a realm attribute, so the
# master realm must become a keycloak_realm. That resource PUTs the WHOLE realm representation on every
# update, so a config that omitted an attribute would reset it to the provider default. To make that
# impossible the realm is IMPORTED and lifecycle.ignore_changes lists EVERY attribute and block of the
# schema (keycloak provider 5.10.0, `terraform providers schema -json`) except the one this block owns,
# web_authn_passwordless_policy: ignored attributes keep their imported (real) value in the plan, so the
# PUT writes back what the server already has. When a provider upgrade adds a realm attribute, add it
# here (until then the first plan after the upgrade shows it as a diff; read that plan before applying).
#
# Not ignored, on purpose: terraform_deletion_protection = true (the provider then refuses to delete the
# realm; to stop managing master use `terraform state rm`, docs/SELF-HOSTING.md) and the passwordless
# policy block. Every attribute of that block is spelled out below because none of them is computed: an
# omitted one would be sent as empty. The values mirror what the live master has today (read from the first
# dry-run on the owner's server, 2026-10-24: ES256 and RS256, passkeys toggle on, `authenticator_attachment`
# unset so platform and security keys are both allowed) and only rpId changes (null to the public host).
# RS256 stays because some authenticators (Windows Hello) offer nothing else. The first plan after the
# import must show changes ONLY inside web_authn_passwordless_policy; if the live master policy was
# customised, mirror its values here before applying.
resource "keycloak_realm" "master" {
  for_each = local.master_passkeys_enabled ? toset(["master"]) : toset([])

  realm = "master"

  terraform_deletion_protection = true

  web_authn_passwordless_policy {
    relying_party_entity_name         = "keycloak"
    relying_party_id                  = var.webauthn_rp_id
    signature_algorithms              = ["ES256", "RS256"]
    attestation_conveyance_preference = "not specified"
    require_resident_key              = var.webauthn_discoverable_credential ? null : "Yes"
    discoverable_credential           = var.webauthn_discoverable_credential ? "required" : null
    user_verification_requirement     = "required"
    avoid_same_authenticator_register = false
    create_timeout                    = 0
    passwordless_passkeys_enabled     = true
  }

  lifecycle {
    ignore_changes = [
      access_code_lifespan,
      access_code_lifespan_login,
      access_code_lifespan_user_action,
      access_token_lifespan,
      access_token_lifespan_for_implicit_flow,
      account_theme,
      action_token_generated_by_admin_lifespan,
      action_token_generated_by_user_lifespan,
      admin_permissions_enabled,
      admin_theme,
      attributes,
      browser_flow,
      client_authentication_flow,
      client_session_idle_timeout,
      client_session_max_lifespan,
      default_default_client_scopes,
      default_optional_client_scopes,
      default_signature_algorithm,
      direct_grant_flow,
      display_name,
      display_name_html,
      docker_authentication_flow,
      duplicate_emails_allowed,
      edit_username_allowed,
      email_theme,
      enabled,
      first_broker_login_flow,
      internationalization,
      login_theme,
      login_with_email_allowed,
      oauth2_device_code_lifespan,
      oauth2_device_polling_interval,
      offline_session_idle_timeout,
      offline_session_max_lifespan,
      offline_session_max_lifespan_enabled,
      organizations_enabled,
      otp_policy,
      password_policy,
      refresh_token_max_reuse,
      registration_allowed,
      registration_email_as_username,
      registration_flow,
      remember_me,
      reset_credentials_flow,
      reset_password_allowed,
      revoke_refresh_token,
      security_defenses,
      smtp_server,
      ssl_required,
      sso_session_idle_timeout,
      sso_session_idle_timeout_remember_me,
      sso_session_max_lifespan,
      sso_session_max_lifespan_remember_me,
      user_managed_access,
      verify_email,
      web_authn_policy,
    ]

    precondition {
      condition     = !local.production || var.webauthn_rp_id != "localhost"
      error_message = "master_passkeys_enabled with profile=production needs webauthn_rp_id = the public Keycloak host name (the .ts.net host you open the console on), never localhost: a passkey registered for another host cannot be used there."
    }
  }
}

# Adopts the existing master realm (always present, id = "master"). Needs Terraform >= 1.7 (for_each in
# import). With master_passkeys_enabled = false the set is empty and nothing is imported.
import {
  for_each = local.master_passkeys_enabled ? toset(["master"]) : toset([])

  to = keycloak_realm.master[each.key]
  id = each.key
}

# ---------------------------------------------------------------------------
# MASTER-PASSKEY-01: browser flow of the MASTER realm (admin console), opt-in.
#
# Same credential step as browser-passkey above, minus passkey-first (the master realm policy keeps
# passwordless_passkeys_enabled = false), so a user with a passkey may use it and a user with only a
# password keeps the plain password form. NO LOCKOUT, by construction:
#   - password only (the bootstrap admin, the owner before enrolling): username, then the password form.
#   - passkey + password: the passkey first, "Try another way" -> password.
#   - the passkey is ADDITIVE: it is registered from the account console of the master realm
#     (Account console > Signing in > Passwordless > Set up) by a user who already signed in with a
#     password. No required action is queued for anyone (the master users are not touched).
# Every invariant of the japan-trip flow applies unchanged (see the numbered list at the top of this
# file): credential authenticators only inside CONDITIONAL subflows guarded by
# conditional-user-configured, authenticator first and condition second, a single REQUIRED credential
# step. Not mirrored: OTP. The stock master browser flow has an optional "Browser - Conditional 2FA";
# this flow has none, so an account that relies on a TOTP app in master would sign in with the
# password alone. The bootstrap admin and OWNER-ADMIN-01 accounts have no OTP; check
# Authentication > Flows > browser in the master console before enabling this if you added one.
#
# keycloak-apply.sh and the other scripts log in with client admin-cli and grant_type=password
# (the DIRECT GRANT flow, "direct grant"), a flow this block never binds or edits.
# ---------------------------------------------------------------------------
resource "keycloak_authentication_flow" "master_browser_passkey" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id    = keycloak_realm.master["master"].id
  alias       = "master-browser-passkey"
  description = "Master browser flow: username, then passkey or password (MASTER-PASSKEY-01)"
  provider_id = "basic-flow"
}

resource "keycloak_authentication_execution" "master_cookie" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_flow.master_browser_passkey[0].alias
  authenticator     = "auth-cookie"
  requirement       = "ALTERNATIVE"
  priority          = 10
}

resource "keycloak_authentication_subflow" "master_forms" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  alias             = "master-passkey-forms"
  description       = "Username, then one credential (passkey or password)"
  parent_flow_alias = keycloak_authentication_flow.master_browser_passkey[0].alias
  provider_id       = "basic-flow"
  requirement       = "ALTERNATIVE"
  priority          = 20
}

resource "keycloak_authentication_execution" "master_username_form" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_subflow.master_forms[0].alias
  authenticator     = "auth-username-form"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_subflow" "master_credential" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  alias             = "master-passkey-or-password"
  description       = "Credential step: exactly one of passkey or password must succeed"
  parent_flow_alias = keycloak_authentication_subflow.master_forms[0].alias
  provider_id       = "basic-flow"
  requirement       = "REQUIRED"
  priority          = 20

  depends_on = [keycloak_authentication_execution.master_username_form]
}

resource "keycloak_authentication_subflow" "master_passkey" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  alias             = "master-passkey"
  description       = "Passkey branch: empty (fails) for users without a registered passkey"
  parent_flow_alias = keycloak_authentication_subflow.master_credential[0].alias
  provider_id       = "basic-flow"
  requirement       = "ALTERNATIVE"
  priority          = 10
}

resource "keycloak_authentication_subflow" "master_passkey_if_configured" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  alias             = "master-passkey-if-configured"
  description       = "Runs WebAuthn passwordless only when the user already has a passkey"
  parent_flow_alias = keycloak_authentication_subflow.master_passkey[0].alias
  provider_id       = "basic-flow"
  requirement       = "CONDITIONAL"
  priority          = 10
}

resource "keycloak_authentication_execution" "master_webauthn_passwordless" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_subflow.master_passkey_if_configured[0].alias
  authenticator     = "webauthn-authenticator-passwordless"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_execution" "master_passkey_condition" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_subflow.master_passkey_if_configured[0].alias
  authenticator     = "conditional-user-configured"
  requirement       = "REQUIRED"
  priority          = 20

  depends_on = [keycloak_authentication_execution.master_webauthn_passwordless]
}

resource "keycloak_authentication_subflow" "master_password" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  alias             = "master-password"
  description       = "Password branch: empty (fails) for users without a password"
  parent_flow_alias = keycloak_authentication_subflow.master_credential[0].alias
  provider_id       = "basic-flow"
  requirement       = "ALTERNATIVE"
  priority          = 20

  depends_on = [keycloak_authentication_subflow.master_passkey]
}

resource "keycloak_authentication_subflow" "master_password_if_configured" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  alias             = "master-password-if-configured"
  description       = "Runs the password form only when the user has a password"
  parent_flow_alias = keycloak_authentication_subflow.master_password[0].alias
  provider_id       = "basic-flow"
  requirement       = "CONDITIONAL"
  priority          = 10
}

resource "keycloak_authentication_execution" "master_password_form" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_subflow.master_password_if_configured[0].alias
  authenticator     = "auth-password-form"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_execution" "master_password_condition" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id          = keycloak_realm.master["master"].id
  parent_flow_alias = keycloak_authentication_subflow.master_password_if_configured[0].alias
  authenticator     = "conditional-user-configured"
  requirement       = "REQUIRED"
  priority          = 20

  depends_on = [keycloak_authentication_execution.master_password_form]
}

# Binds ONLY the browser flow: the other flows are optional and computed in the provider schema, so
# they keep the values the server has. The binding PUTs the whole realm too, so it waits for the realm
# resource (whose own PUT carries the browser flow it read at plan time) and for every execution: the
# flow is bound only once it is complete, never half built. Destroying this resource (rollback) is
# expected to reset the bindings to Keycloak's stock flows; verify in the console (docs/SELF-HOSTING.md).
resource "keycloak_authentication_bindings" "master_browser_flow" {
  count = local.master_passkeys_enabled ? 1 : 0

  realm_id = keycloak_realm.master["master"].id
  # The pointer (master-mfa.tf): "master-browser-passkey" (v1, default) or "master-browser-passkey-v2".
  browser_flow = local.master_active_browser_flow

  depends_on = [
    keycloak_realm.master,
    keycloak_authentication_execution.master_cookie,
    keycloak_authentication_execution.master_username_form,
    keycloak_authentication_execution.master_webauthn_passwordless,
    keycloak_authentication_execution.master_passkey_condition,
    keycloak_authentication_execution.master_password_form,
    keycloak_authentication_execution.master_password_condition,
    # v2 (MASTER-MFA-01): bound only once every execution exists, like v1.
    keycloak_authentication_execution.master_cookie_v2,
    keycloak_authentication_execution.master_username_form_v2,
    keycloak_authentication_execution.master_webauthn_passwordless_v2,
    keycloak_authentication_execution.master_passkey_condition_v2,
    keycloak_authentication_execution.master_password_form_v2,
    keycloak_authentication_execution.master_otp_form_v2,
  ]

  lifecycle {
    precondition {
      condition     = var.master_browser_flow_version == "v1" || local.master_mfa_flow_enabled
      error_message = "master_browser_flow_version = \"v2\" needs master_mfa_flow_enabled = true (the v2 flow must exist before the pointer moves to it). docs/security/mfa-master-realm.md"
    }
  }
}
