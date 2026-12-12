# Recovery hardening: what is done and what waits for the owner

Audit 2026-12-12, findings SV-01, BE-01, AU-01, AU-02, IDP-01 and M5. This page lists the parts that
were left prepared instead of applied, because they change the live realm or need a decision.

## Done in the backend (branch `claude/clever-hypatia-ntv99h`)

| Finding | Commit | What changed |
|---------|--------|--------------|
| SV-01 / BE-01 | ce6b925 | The reset is bound to the Keycloak subject stored on the recovery row (`expectedUserId`); accounts in deletion are excluded. |
| AU-02 | 1b45f86 | At most 10 wrong codes per account and purpose in 24 hours (`otp_failures`, migration 0035). |
| IDP-01 / M5 (backend half) | b14d471 | Recovering a passkey-only account no longer sets a password: Keycloak mails a 15-minute link to register a new passkey and every session is closed. `RECOVERY_PASSKEY_POLICY=password` restores the old behaviour. |
| SV-01 / IDP-01 | bfb07b0 | Real-stack test `tests/e2e/real-stack-recovery.spec.ts`, wired into `keycloak-flow.yml`. |

## Owner check before relying on the IDP-01 backend change

- The passkey link is sent by Keycloak (`execute-actions-email`), so the realm needs working SMTP.
  `deploy/selfhost` already configures it; `./scripts/mail-test.sh` proves it.
- Run the `keycloak-flow.yml` workflow once on the branch and confirm the new real-stack spec passes
  (it could not run in the session that wrote it: no Docker).

## IDP-01, realm half: prepared, not applied

The audit's realm changes, and why each one is not in Terraform yet:

1. `reset_password_allowed = false`. This removes Keycloak's own "Forgot your password?" link, which
   is still the shortest path to set a password on a passkey-only account without going through
   the backend. It is not applied because:
   - the password step of the v4 theme has no other recovery link (the `recover.html` link in
     `footer.ftl` is shown on passkey steps only), so password users would lose their way back in;
   - `tests/e2e/idp-i18n.spec.ts` uses that link to check the reset mail's language.
   Proposed path, per `docs/practices/keycloak-theme-flow-versioning.md`: clone the login theme as
   `japan-trip-v5`, make the password step link to `recover.html` when `realm.resetPasswordAllowed`
   is false, repoint the realm to v5, then add a Terraform variable
   `reset_password_allowed` defaulting to `!local.production` (local keeps the stock flow for the
   i18n test; production closes it), with a `tftest` for both profiles.
2. `security_notice_emails = true`: already the default of the self-hosted kit
   (`SECURITY_NOTICE_EMAILS=true` in `deploy/selfhost/.env.example`, passed by `keycloak-apply.sh`).
   The Terraform module keeps `false` on purpose for a Keycloak it does not start, because the
   listener needs the include-events filter set at Keycloak start-up. No change needed.
3. `action_token_generated_by_admin_lifespan = "15m"`: every admin-sent link in this repo already
   passes its own lifespan (`add-user.sh` and the backend's passkey link, 900 s), so the realm
   default only matters for links sent by hand from the admin console. Low value; left as is.
4. The reset mail text "your current password keeps working" (`passwordResetNote`) is wrong for a
   passkey-only user. It disappears with step 1 in production; fix the wording in the v5 clone.

## AU-01: limit the recovery service account (prepared, not applied)

Today `travelmap-recovery` holds `realm-management/view-users` and `manage-users`: whoever has its
secret can take over any account in the realm. The backend now uses these Admin API calls:
find user by e-mail, read credentials, reset password, delete a credential, send
`execute-actions-email`, log out, disable.

Proposed steps (Keycloak 26.8.1 in `deploy/selfhost/keycloak/Dockerfile` supports Fine-Grained
Admin Permissions v2):

1. Put every app user in a group `travelmap-users` (Keycloak default group, plus a one-off kcadm
   loop for existing users). Admin and console accounts stay out of it.
2. Turn on admin permissions v2 for the realm and give the service account a Users permission
   limited to that group, with only the scopes the calls above need. **Confirm the scope names and
   the Terraform provider's support for v2 against the Keycloak and provider documentation before
   writing the HCL**: this page does not assume them.
3. Remove the global `manage-users` / `view-users` roles from the service account.
4. Turn on admin events for the realm (no representation, short retention) so a reset without a
   matching `pending_recovery` row can be spotted.
5. Later: `private_key_jwt` client authentication instead of a shared secret (RFC 7523), so the
   credential does not live in `.env` (see also the backup finding M3).

Test plan once applied: `tests/adversarial/recovery.test.ts` keeps passing against the fake; a
real-stack check that the service account gets 403 on a user outside the group (for example the
owner's console account).

## AU-02 follow-up

When the 10-failure limit is reached the API answers 429; the account owner is not told. A short
notice mail ("someone tried codes for your account") is a reasonable addition but needs copy in both
languages; left for the UX wave.
