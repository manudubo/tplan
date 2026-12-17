# Roadmap 03 (docs/design/roadmap/03-step-up-acr-borrado.md): step-up with ACR before deleting the account or a passkey.
# Prepared, never applied by an agent. Lab first, then production: docs/security/stepup-acr-runbook.md.
# Tests: tests/stepup-flow.tftest.hcl (mock provider) and frontend/tests/stepup-flow-tf.test.ts (static shape).
#
# Versioning (docs/practices/keycloak-theme-flow-versioning.md): a CLONE of browser-passkey (flows.tf, v1, untouched)
# named browser-passkey-v2, every sub-flow and config suffixed -v2. Two switches, both off by default, so the plan does
# not change until the owner opts in:
#   stepup_flow_enabled   creates the v2 objects (unbound: nobody signs in through them yet)
#   browser_flow_version  the ONE pointer the realm's browser binding reads: "v1" (default) or "v2". With v2 the realm
#                         also gets the attribute acr.loa.map (main.tf), so the pointer moves both in one apply and
#                         rollback (back to v1) removes both.
#
#   browser-passkey-v2 (basic-flow)
#   ├── auth-cookie                                       ALTERNATIVE
#   └── passkey-forms-v2                                  ALTERNATIVE  (basic-flow)
#       ├── loa1-v2                                       CONDITIONAL  level 1: today's sign-in, unchanged
#       │   ├── conditional-level-of-authentication       REQUIRED     level 1, max age 10 h (stepup-loa1-v2)
#       │   ├── auth-username-form                        REQUIRED
#       │   └── passkey-or-password-v2                    REQUIRED     the v1 credential step, cloned branch by branch
#       │       ├── passkey-done-v2 / passkey-done-if-used-v2      (conditional-credential passkey-used-v2, allow-access)
#       │       ├── passkey-v2 / passkey-if-configured-v2          (webauthn-authenticator-passwordless, configured)
#       │       └── password-v2 / password-if-configured-v2        (auth-password-form, configured)
#       └── loa2-v2                                       CONDITIONAL  level 2: a passkey step, only when acr_values asks
#           ├── conditional-level-of-authentication       REQUIRED     level 2, max age 0: asked again every time
#           └── stepup-passkey-v2                         CONDITIONAL
#               ├── webauthn-authenticator-passwordless   REQUIRED     (first: see invariant 4 in flows.tf)
#               ├── conditional-user-configured           REQUIRED     only for an account that has a passkey
#               └── conditional-credential                REQUIRED     only when no passkey was used in this sign-in
#                                                                      (stepup-passkey-not-used-v2, included = false)
#
# Why this shape:
# - Level 1 is today's flow word for word. A plain sign-in (no acr_values) runs it and nothing else: Keycloak treats a
#   request without acr as the lowest level of the flow. UNVERIFIED on 26.8.1; the runbook's first lab check is exactly
#   that a plain sign-in still asks the username and one credential, and that a username alone never signs in.
# - Level 2 asks the passkey once. The SPA's step-up sign-in sends prompt=login, so level 1 runs too: when the person
#   chose the passkey there, the "not used" condition skips level 2 (one Face ID, not two); when they typed the password,
#   level 2 asks the passkey.
# - Decision 1 (account/stepup.ts in the backend): an account with only a password cannot do a passkey step. Keycloak 26
#   has no "user has no passkey" condition, and a skipped conditional subflow counts as passed, so for such an account
#   level 2 is reached by its fresh password at level 1. That is the decision: a password-only account deletes with a
#   fresh password (LoA 1 plus max_age); the backend asks LoA 2 only of accounts that hold a passkey, where
#   conditional-user-configured makes the passkey step mandatory. The SPA asks acr_values=2 only for those.
# - Config keys of conditional-level-of-authentication (loa-condition-level, loa-max-age) are Keycloak 26's
#   ConditionalLoaAuthenticatorFactory names; UNVERIFIED against a live 26.8.1, the lab check reads them back.

locals {
  stepup_flow_enabled = var.stepup_flow_enabled
  # The pointer. Only this value decides which browser flow the realm uses.
  active_browser_flow  = var.browser_flow_version == "v2" ? "browser-passkey-v2" : "browser-passkey"
  browser_flow_v2_live = var.browser_flow_version == "v2"
  # Realm attribute acr.loa.map (names Keycloak puts in the token's acr). The backend keeps the same table
  # (backend/src/account/stepup.ts ACR_LOA_MAP; a test compares them).
  acr_loa_map = { password = "1", passkey = "2" }
  # Level 1 lasts like a long SSO session (Keycloak's documented default); level 2 is never remembered.
  stepup_loa1_max_age = 36000
  stepup_loa2_max_age = 0
}

resource "keycloak_authentication_flow" "browser_passkey_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id    = keycloak_realm.japan_trip.id
  alias       = "browser-passkey-v2"
  description = "Browser flow v2: the v1 sign-in at LoA 1, plus a passkey step at LoA 2 (roadmap 03)"
  provider_id = "basic-flow"
}

resource "keycloak_authentication_execution" "cookie_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_flow.browser_passkey_v2[0].alias
  authenticator     = "auth-cookie"
  requirement       = "ALTERNATIVE"
  priority          = 10
}

resource "keycloak_authentication_subflow" "passkey_forms_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  alias             = "passkey-forms-v2"
  description       = "Level 1 (username and one credential), then level 2 (a passkey) when acr_values asks for it"
  parent_flow_alias = keycloak_authentication_flow.browser_passkey_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "ALTERNATIVE"
  priority          = 20

  depends_on = [keycloak_authentication_execution.cookie_v2]
}

# --- Level 1: today's sign-in ---------------------------------------------------------------------------------------

resource "keycloak_authentication_subflow" "loa1_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  alias             = "loa1-v2"
  description       = "Level of Authentication 1: username, then passkey or password (the v1 sign-in)"
  parent_flow_alias = keycloak_authentication_subflow.passkey_forms_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "CONDITIONAL"
  priority          = 10
}

resource "keycloak_authentication_execution" "loa1_condition_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.loa1_v2[0].alias
  authenticator     = "conditional-level-of-authentication"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_execution_config" "loa1_condition_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id     = keycloak_realm.japan_trip.id
  execution_id = keycloak_authentication_execution.loa1_condition_v2[0].id
  alias        = "stepup-loa1-v2"
  config = {
    "loa-condition-level" = "1"
    "loa-max-age"         = tostring(local.stepup_loa1_max_age)
  }
}

resource "keycloak_authentication_execution" "username_form_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.loa1_v2[0].alias
  authenticator     = "auth-username-form"
  requirement       = "REQUIRED"
  priority          = 20

  depends_on = [keycloak_authentication_execution.loa1_condition_v2]
}

resource "keycloak_authentication_subflow" "credential_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  alias             = "passkey-or-password-v2"
  description       = "Credential step: exactly one of passkey or password must succeed"
  parent_flow_alias = keycloak_authentication_subflow.loa1_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "REQUIRED"
  priority          = 30

  depends_on = [keycloak_authentication_execution.username_form_v2]
}

resource "keycloak_authentication_subflow" "passkey_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  alias             = "passkey-v2"
  description       = "Passkey branch, empty (fails) for users without a registered passkey"
  parent_flow_alias = keycloak_authentication_subflow.credential_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "ALTERNATIVE"
  priority          = 10
}

resource "keycloak_authentication_subflow" "passkey_if_configured_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  alias             = "passkey-if-configured-v2"
  description       = "Runs WebAuthn passwordless only when the user already has a passkey"
  parent_flow_alias = keycloak_authentication_subflow.passkey_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "CONDITIONAL"
  priority          = 10
}

resource "keycloak_authentication_execution" "webauthn_passwordless_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.passkey_if_configured_v2[0].alias
  authenticator     = "webauthn-authenticator-passwordless"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_execution" "passkey_condition_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.passkey_if_configured_v2[0].alias
  authenticator     = "conditional-user-configured"
  requirement       = "REQUIRED"
  priority          = 20

  depends_on = [keycloak_authentication_execution.webauthn_passwordless_v2]
}

resource "keycloak_authentication_subflow" "password_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  alias             = "password-v2"
  description       = "Password branch, empty (fails) for users without a password"
  parent_flow_alias = keycloak_authentication_subflow.credential_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "ALTERNATIVE"
  priority          = 20

  depends_on = [keycloak_authentication_subflow.passkey_v2]
}

resource "keycloak_authentication_subflow" "password_if_configured_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  alias             = "password-if-configured-v2"
  description       = "Runs the password form only when the user has a password"
  parent_flow_alias = keycloak_authentication_subflow.password_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "CONDITIONAL"
  priority          = 10
}

resource "keycloak_authentication_execution" "password_form_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.password_if_configured_v2[0].alias
  authenticator     = "auth-password-form"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_execution" "password_condition_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.password_if_configured_v2[0].alias
  authenticator     = "conditional-user-configured"
  requirement       = "REQUIRED"
  priority          = 20

  depends_on = [keycloak_authentication_execution.password_form_v2]
}

resource "keycloak_authentication_subflow" "passkey_done_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  alias             = "passkey-done-v2"
  description       = "Credential step already satisfied: a passkey was used on the username page"
  parent_flow_alias = keycloak_authentication_subflow.credential_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "ALTERNATIVE"
  priority          = 5

  depends_on = [keycloak_authentication_subflow.password_v2]
}

resource "keycloak_authentication_subflow" "passkey_done_if_used_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  alias             = "passkey-done-if-used-v2"
  description       = "Allows the credential step only when a passkey has been validated in this session"
  parent_flow_alias = keycloak_authentication_subflow.passkey_done_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "CONDITIONAL"
  priority          = 10
}

resource "keycloak_authentication_execution" "passkey_done_condition_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.passkey_done_if_used_v2[0].alias
  authenticator     = "conditional-credential"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_execution" "passkey_done_allow_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.passkey_done_if_used_v2[0].alias
  authenticator     = "allow-access-authenticator"
  requirement       = "REQUIRED"
  priority          = 20

  depends_on = [keycloak_authentication_execution.passkey_done_condition_v2]
}

resource "keycloak_authentication_execution_config" "passkey_done_condition_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id     = keycloak_realm.japan_trip.id
  execution_id = keycloak_authentication_execution.passkey_done_condition_v2[0].id
  alias        = "passkey-used-v2"
  config = {
    credentials = "webauthn-passwordless"
    included    = "true"
  }
}

# --- Level 2: a passkey step --------------------------------------------------------------------------------------

resource "keycloak_authentication_subflow" "loa2_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  alias             = "loa2-v2"
  description       = "Level of Authentication 2: a passkey step, asked only when the client requests acr 2"
  parent_flow_alias = keycloak_authentication_subflow.passkey_forms_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "CONDITIONAL"
  priority          = 20

  depends_on = [keycloak_authentication_subflow.loa1_v2]
}

resource "keycloak_authentication_execution" "loa2_condition_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.loa2_v2[0].alias
  authenticator     = "conditional-level-of-authentication"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_execution_config" "loa2_condition_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id     = keycloak_realm.japan_trip.id
  execution_id = keycloak_authentication_execution.loa2_condition_v2[0].id
  alias        = "stepup-loa2-v2"
  config = {
    "loa-condition-level" = "2"
    "loa-max-age"         = tostring(local.stepup_loa2_max_age)
  }
}

resource "keycloak_authentication_subflow" "stepup_passkey_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  alias             = "stepup-passkey-v2"
  description       = "The passkey for level 2, for an account that has one, unless a passkey was already used in this sign-in"
  parent_flow_alias = keycloak_authentication_subflow.loa2_v2[0].alias
  provider_id       = "basic-flow"
  requirement       = "CONDITIONAL"
  priority          = 20

  depends_on = [keycloak_authentication_execution.loa2_condition_v2]
}

resource "keycloak_authentication_execution" "stepup_webauthn_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.stepup_passkey_v2[0].alias
  authenticator     = "webauthn-authenticator-passwordless"
  requirement       = "REQUIRED"
  priority          = 10
}

resource "keycloak_authentication_execution" "stepup_configured_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.stepup_passkey_v2[0].alias
  authenticator     = "conditional-user-configured"
  requirement       = "REQUIRED"
  priority          = 20

  depends_on = [keycloak_authentication_execution.stepup_webauthn_v2]
}

resource "keycloak_authentication_execution" "stepup_not_used_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id          = keycloak_realm.japan_trip.id
  parent_flow_alias = keycloak_authentication_subflow.stepup_passkey_v2[0].alias
  authenticator     = "conditional-credential"
  requirement       = "REQUIRED"
  priority          = 30

  depends_on = [keycloak_authentication_execution.stepup_configured_v2]
}

resource "keycloak_authentication_execution_config" "stepup_not_used_v2" {
  count = local.stepup_flow_enabled ? 1 : 0

  realm_id     = keycloak_realm.japan_trip.id
  execution_id = keycloak_authentication_execution.stepup_not_used_v2[0].id
  alias        = "stepup-passkey-not-used-v2"
  config = {
    credentials = "webauthn-passwordless"
    included    = "false"
  }
}
