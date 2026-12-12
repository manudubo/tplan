# KC-POL-01: a dedicated client scope for the SPA client and a client policy that requires PKCE S256 and a
# secure session from it. Everything here is off by default (variables.tf): with the defaults this file
# creates nothing and the SPA client is exactly as main.tf defines it.
#
# Why a dedicated scope
#   The SPA client had full_scope_allowed = true, which Keycloak deprecates for a public client: every realm
#   role of the user lands in the access token. With full scope off, the token keeps only what default client
#   scopes and mappers add. The scope `japan-trip-frontend` carries the audience mapper the API checks
#   (aud = japan-trip-frontend, backend/src/auth/keycloak.ts validateAudience; azp is a built-in claim) so that
#   claim does not depend on the client's own mapper. The profile and email claims (sub, name, email,
#   email_verified, preferred_username) come from the default scopes `profile` and `email`, which stay
#   attached (var.frontend_default_scopes), and are not affected by full scope.
#   The client's own audience mapper (main.tf) is kept, not moved: moving it would be a destroy and recreate,
#   which keycloak-apply.sh refuses. Two mappers adding the same audience produce one `aud` entry.
#
# Why the policy keys on the scope and not on "public clients"
#   A condition on the client access type would also hit the realm's built-in public client `account-console`
#   and could break the account pages if one of its requests lacked state or nonce. A condition on the default
#   scope `japan-trip-frontend` selects exactly the SPA client.
#
# What the policy changes in practice
#   The SPA client already has pkce_code_challenge_method = "S256" and keycloak-js sends PKCE S256, state and a
#   nonce, so no sign-in changes. The policy is defence in depth: it refuses an authorization request without
#   PKCE S256 or without state/nonce even if someone edits the client in the console (and, with auto-configure,
#   re-sets S256 on every client update).
#   KNOWN BROKEN on Keycloak 26.8.1 (CI, 2026-11-04): the profile PUT answered 400 "proposed client profile contains the executor, which
#   does not have valid provider, or has invalid configuration". Cause found by reading the Keycloak source (tags 26.0.0 and main,
#   PKCEEnforcerExecutorFactory, SecureSessionEnforceExecutorFactory, ClientScopesConditionFactory): the secure-session executor's provider id is
#   `secure-session`, not `secure-session-enforcer` (the Java class is SecureSessionEnforceExecutor). `pkce-enforcer` + `auto-configure` is right.
#   The condition `client-scopes` takes the keys `scopes` (multivalued) and `type` (Default | Optional | Any); the old key `scope` did not exist.
#   Corrected, but NOT yet run against a real Keycloak: keep client_policies_enabled = false until CI applies it.
#   STILL UNVERIFIED: how the provider encodes the multivalued `scopes` in `configuration` (jsonencode of a list is the best guess), and that
#   the provider's profile and policy resources leave Keycloak's built-in (global) profiles and policies alone.
#
# Lockout risk: a mistake here can make every SPA sign-in fail with an authorization error, and the SPA is
# the only way into the app. The master realm console is a different realm and is not affected. Roll back with
# client_policies_enabled = false (removes the policy first, then the profile) and read docs/SELF-HOSTING.md.

locals {
  frontend_scope_name = "japan-trip-frontend"
}

resource "keycloak_openid_client_scope" "frontend" {
  count = var.frontend_dedicated_scope ? 1 : 0

  realm_id    = keycloak_realm.japan_trip.id
  name        = local.frontend_scope_name
  description = "Claims specific to the Japan Trip SPA client: the audience the API checks"
  # Keeps the `scope` claim of the token as it is today (openid profile email).
  include_in_token_scope = false
}

resource "keycloak_openid_audience_protocol_mapper" "frontend_scope_audience" {
  count = var.frontend_dedicated_scope ? 1 : 0

  realm_id                   = keycloak_realm.japan_trip.id
  client_scope_id            = keycloak_openid_client_scope.frontend[0].id
  name                       = "audience-frontend"
  included_client_audience   = keycloak_openid_client.japan_trip_frontend.client_id
  add_to_id_token            = false
  add_to_access_token        = true
  add_to_token_introspection = true
}

# Authoritative for the client's DEFAULT scopes (like keycloak_openid_client_optional_scopes in main.tf for the
# optional ones): scopes not listed are detached. The list is frontend_default_scopes plus the dedicated scope.
resource "keycloak_openid_client_default_scopes" "japan_trip_frontend" {
  count = var.frontend_dedicated_scope ? 1 : 0

  realm_id       = keycloak_realm.japan_trip.id
  client_id      = keycloak_openid_client.japan_trip_frontend.id
  default_scopes = concat(
    var.frontend_default_scopes,
    [keycloak_openid_client_scope.frontend[0].name],
    # IDP-03 v2 (account-roles-v2.tf): with the pointer on v2 the account-role scope joins the list; on v1 nothing changes.
    local.frontend_account_v2_active ? keycloak_openid_client_scope.frontend_account_v2[*].name : [],
  )

  depends_on = [keycloak_openid_client_optional_scopes.japan_trip_frontend]
}

resource "keycloak_realm_client_policy_profile" "frontend_hardening" {
  count = var.client_policies_enabled ? 1 : 0

  realm_id    = keycloak_realm.japan_trip.id
  name        = "japan-trip-frontend-hardening"
  description = "PKCE S256 and a secure session (state and nonce) for the Japan Trip SPA client"

  executor {
    name = "pkce-enforcer"
    configuration = {
      "auto-configure" = "true"
    }
  }

  executor {
    name = "secure-session"
  }

  lifecycle {
    precondition {
      condition     = var.frontend_dedicated_scope
      error_message = "client_policies_enabled = true needs frontend_dedicated_scope = true (the policy applies to clients that have that default scope)."
    }
  }
}

resource "keycloak_realm_client_policy_profile_policy" "frontend_hardening" {
  count = var.client_policies_enabled ? 1 : 0

  realm_id    = keycloak_realm.japan_trip.id
  name        = "japan-trip-frontend-policy"
  description = "Applies the frontend hardening profile to clients with the japan-trip-frontend default scope"
  enabled     = true
  profiles    = [keycloak_realm_client_policy_profile.frontend_hardening[0].name]

  condition {
    name = "client-scopes"
    configuration = {
      type  = "Default"
      scopes = jsonencode([local.frontend_scope_name])
    }
  }

  # The scope must be attached to the client before the policy can select it.
  depends_on = [keycloak_openid_client_default_scopes.japan_trip_frontend]
}

# Why full scope off needs two roles of the `account` client back (found by the first CI run of KC-POL-01).
#   The profile page and the passkey campaign list the user's passkeys with Keycloak's Account REST API
#   (GET /realms/<realm>/account/credentials, frontend/src/pages/profile.ts and modules/passkeyCampaign.ts) using the
#   SPA's access token. That API answers 403 unless the token carries the account client's `manage-account` or
#   `view-profile` role. With full_scope_allowed = true the token had them (every role of the user); with false it has
#   only what the client's Scope tab maps, so the passkey list stopped loading. The backend reads no role from the
#   token, but Keycloak's own Account API does.
#   Only these two roles are mapped, no realm role. `manage-account` is a composite that contains `manage-account-links`,
#   so that one is in the token too (a scope mapping of a composite covers its children); nothing else of the account
#   client is. Removing or adding a passkey does not use the Account API (it is the kc_action flow), and the backend
#   calls Keycloak with its own service account.
#   Only with full scope off: with the default (true) nothing is created and nothing changes.
#   IDP-03 (audit 2026-12-12): manage-account is more than the GET needs. account-roles-v2.tf prepares v2, view-profile alone.
data "keycloak_openid_client" "account" {
  count = var.frontend_full_scope_allowed ? 0 : 1

  realm_id  = local.realm_name # not keycloak_realm.japan_trip.*: see local.realm_name
  client_id = "account"
}

data "keycloak_role" "account_role" {
  for_each = var.frontend_full_scope_allowed ? toset([]) : toset(["manage-account", "view-profile"])

  realm_id  = local.realm_name
  client_id = data.keycloak_openid_client.account[0].id
  name      = each.key
}

# v1 of the account roles. With frontend_account_roles = "v2" these two mappings go (the scope of account-roles-v2.tf
# carries view-profile alone); back on "v1" they are created again.
resource "keycloak_generic_role_mapper" "frontend_scope_account_role" {
  for_each = { for name, role in data.keycloak_role.account_role : name => role if !local.frontend_account_v2_active }

  realm_id  = keycloak_realm.japan_trip.id
  client_id = keycloak_openid_client.japan_trip_frontend.id
  role_id   = each.value.id
}
