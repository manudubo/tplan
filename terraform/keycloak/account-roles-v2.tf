# IDP-03 / AI-10 (audit 2026-12-12): which roles of Keycloak's `account` client the SPA's access token carries once full
# scope is off. PREPARED, NOT APPLIED: both switches below keep today's realm, so a plan with the current tfvars changes
# nothing. Steps, order and rollback: docs/security/api-audience-and-scopes.md.
#
# v1 (live once frontend_full_scope_allowed = false; client-policies.tf, frontend_scope_account_role)
#   manage-account and view-profile mapped on the SPA client itself. manage-account is a composite with
#   manage-account-links, so the token carries three roles, and a leaked SPA token can WRITE through the Account REST API:
#   delete credentials, change the profile, end sessions, unlink identity providers.
#
# v2 (this file): a client scope `japan-trip-frontend-account-v2` with a role scope mapping for account/view-profile only,
#   attached as a default scope to the SPA client and to no other client.
#   Why view-profile alone is enough: the only Account REST calls the SPA makes are
#   GET /realms/<realm>/account/credentials?type=... (frontend/src/pages/profile.ts, modules/passkeyCampaign.ts;
#   frontend/tests/account-roles-v2.test.ts fails if another call appears). Keycloak's AccountCredentialResource accepts
#   that GET with manage-account OR view-profile; every write (DELETE or PUT of a credential, POST /account, DELETE of a
#   session or a linked account) requires manage-account. Adding or removing a passkey does not use the Account API
#   (kc_action flow and DELETE /api/users/me/passkeys/:id in the backend). Read from the Keycloak source, NOT yet run
#   against a real Keycloak: the activation steps check it on the owner's realm.
#   Why a client scope and not an edit of v1: the practice (docs/practices/keycloak-theme-flow-versioning.md) is clone,
#   then repoint. v1 lives on the client's own Scope tab and cannot be "unpointed"; a scope can be detached, so the v2
#   object stays in the realm after a rollback (evidence) and rollback creates the v1 mappings again with no destroy.
#
# Two switches, like a theme or flow version:
#   frontend_account_scope_v2 = true   creates the v2 scope and its one role mapping, attached to nobody (no token changes).
#   frontend_account_roles    = "v2"   the pointer: attaches the scope to the SPA client's default scopes and removes the
#                                      v1 mappings from the client (two destroys: keycloak-apply.sh needs ALLOW_DESTROY=1).
#   Rollback: frontend_account_roles = "v1" (one update, two creations, no destroy).

locals {
  frontend_account_v2_scope_name = "japan-trip-frontend-account-v2"
  # The account-client roles a v2 token may carry. Only what the SPA's Account REST calls need; nothing composite.
  frontend_account_v2_roles  = ["view-profile"]
  frontend_account_v2_active = var.frontend_account_roles == "v2"
}

data "keycloak_openid_client" "account_v2" {
  count = var.frontend_account_scope_v2 ? 1 : 0

  realm_id  = local.realm_name # not keycloak_realm.japan_trip.*: see local.realm_name
  client_id = "account"
}

data "keycloak_role" "account_v2" {
  for_each = var.frontend_account_scope_v2 ? toset(local.frontend_account_v2_roles) : toset([])

  realm_id  = local.realm_name
  client_id = data.keycloak_openid_client.account_v2[0].id
  name      = each.key
}

resource "keycloak_openid_client_scope" "frontend_account_v2" {
  count = var.frontend_account_scope_v2 ? 1 : 0

  realm_id    = keycloak_realm.japan_trip.id
  name        = local.frontend_account_v2_scope_name
  description = "Japan Trip SPA: the one account-client role its Account REST calls need (view-profile). v2 of the client-level mapping."
  # A role-only scope: the `scope` claim stays openid profile email.
  include_in_token_scope = false
}

resource "keycloak_generic_role_mapper" "frontend_account_v2" {
  for_each = data.keycloak_role.account_v2

  realm_id        = keycloak_realm.japan_trip.id
  client_scope_id = keycloak_openid_client_scope.frontend_account_v2[0].id
  role_id         = each.value.id
}
