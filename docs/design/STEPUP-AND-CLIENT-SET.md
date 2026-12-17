# Step-up authentication (KC-STEPUP-01) and client set (KC-CLIENTS-01): design

Status: design only. Nothing here is implemented, because `terraform` is not available where this was written
(no `terraform validate`/`test`) and the key Keycloak facts below are unverified on a real server.

## Today

- The backend gates sensitive routes on `auth_time` (`reauth_required`, `backend/src/routes/users.ts`, `account/deletion.ts`):
  "signed in interactively within N seconds". It reads no `acr`.
- Realm clients (`terraform/keycloak/main.tf`): `japan-trip-frontend` (public, PKCE S256), `japan-trip-api`,
  `travelmap-recovery` (service account, `create_recovery_client`), `japan-trip-worker` (confidential, manage-users,
  `create_worker_client`, local E2E fixtures only). Browser flow `browser_passkey` is bound realm-wide (`flows.tf`).

## KC-STEPUP-01: what changes

Goal: a sensitive action requires a stronger authentication level than a plain session cookie, expressed as `acr`.

Realm (Terraform, behind `stepup_enabled`, default `false`; nothing is created when false):
1. Realm attribute `acr.loa.map` = `{"passkey":"2","password":"1"}` (JSON string). Unverified whether the
   `keycloak_realm` resource can set it (`attributes` map) without Keycloak or the provider rewriting it; the
   `keycloak_realm.attributes` argument is the candidate. A `tftest` can only check the plan value.
2. In the browser flow, a `Condition - Level of Authentication` (`conditional-level-of-authentication`, config
   `loa-condition-level`, `loa-max-age`) on the passkey subflow so a passkey sign-in sets LoA 2. This edits
   `flows.tf`, the owner's login path: the riskiest part. Resources: `keycloak_authentication_execution` +
   `keycloak_authentication_execution_config` (config keys to confirm against the 26.8 source, as was done for
   client policies).
3. Optionally the `acr` client scope (already a default scope, `frontend_default_scopes`) emits the claim; no change.

App:
- SPA requests step-up with `acr_values=2` (keycloak-js `login({acr: {values:['2'], essential:true}})` in 26.x) before
  calling a sensitive route; backend adds an `acr` check next to the `auth_time` check, accepting either only while
  `STEPUP_REQUIRE_ACR` is off. Backend part stays unmerged until the realm part is proven.

Flag: `stepup_enabled` (Terraform, default false) and `STEPUP_REQUIRE_ACR` (backend, default off). Both must be on.

CI on a real Keycloak (`scripts/ci/keycloak-flow.sh`), mirroring the dedicated-scope step: apply defaults, then
`stepup_enabled = true`; assert the plan is only additive (no destroy/replace of `keycloak_authentication_flow`
bindings); then in `tests/e2e`: password-only token has `acr` `1` or none, passkey sign-in token has `acr` `2`,
`acr_values=2` on a password session forces the passkey form, and `/api/users/me` flows still pass.
Plus `tests/*.tftest.hcl` for the plan shape (off = zero resources).

Risks to the owner's login: a wrong LoA condition in the browser flow can loop or refuse every sign-in, including
the owner's (the master realm console is a separate realm and keeps working). Passwords-only accounts could never
reach LoA 2: sensitive actions would be blocked for them; decide the policy first.

Rollback: `stepup_enabled = false` and apply (removes the execution and attribute); or in the master console,
`japan-trip` realm, Authentication, rebind the browser flow to the built-in `browser`. No user or credential data
is touched.

## KC-CLIENTS-01: what changes

Mostly subtraction and tests, little new infrastructure:
- Keep `frontend`, `api`, `travelmap-recovery`.
- `worker`: used only by local E2E fixtures (`create_worker_client` default true locally, false in production,
  `keycloak-flow.sh` reads its secret). Folding it into `travelmap-recovery` would give the recovery client
  manage-users in CI only through a different variable; removing it breaks the `kcAdmin` fixture. Recommendation:
  leave it, document it as test-only, and add a guard test that production profiles never create it. Owner decision.
- `admin-tooling`: not created. Only worth it if the console is used for login; it would be a confidential client with
  `authentication_flow_binding_overrides { browser_id = passkey flow }`. Variable `create_admin_tooling_client`,
  default false. Needs the same flag discipline; defer until used.
- `mobile`, `reporting`: not created until a real consumer exists.
- A `.tftest.hcl` per client (existing ones: partial in `client-scopes`, `frontend-origins`): assert access type,
  PKCE, grant flags, `full_scope_allowed`, default/optional scopes per client.

CI: the existing plan-shape assertions in `keycloak-flow.sh` extend to "defaults leave all clients unchanged".
Risk: removing or changing a client in an apply is refused by `keycloak-apply.sh` (destroy); adding is low risk.
Rollback: variable back to false, apply.

## Decisions for the owner

1. **Taken (2026-12-17, roadmap 03):** password-only accounts can delete themselves with LoA 1, a password typed again
   (`acr` >= 1 and `auth_time` within 300 s); accounts with a passkey (`webauthn-passwordless`) need LoA 2. The backend
   decides per account from Keycloak's credential list (503 when it cannot ask) and names the level in the 403
   `step_up_required`. Why: the right to delete applies to every account, also on a device without WebAuthn; a
   password-only account has no stronger factor to ask for; and Keycloak 26 has no "user has no passkey" condition (a
   skipped conditional subflow counts as passed), so the flow cannot express "enrol first". Deleting a passkey also
   needs LoA 2, so a stolen password cannot strip the passkeys and then delete the account as a password-only one.
   Built as a cloned `browser-passkey-v2` (`terraform/keycloak/stepup-flow.tf`), not an edit of `flows.tf`, which
   also settles decision 2. Runbook: `docs/security/stepup-acr-runbook.md`.
2. Accept an edit to `flows.tf` (login path) for LoA, given the lockout risk, or keep `auth_time` only.
3. Fold, keep or remove the `worker` client (recommendation: keep, test-only).
4. Is the console used for login (then `admin-tooling`), or not (skip)?
