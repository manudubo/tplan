# Recovery hardening: what is done and what waits for the owner

Audit 2026-12-12, findings SV-01, BE-01, AU-01, AU-02, IDP-01 and M5. This page lists the parts that
were left prepared instead of applied, because they change the live realm or need a decision.

## Done in the backend (branch `claude/clever-hypatia-ntv99h`)

| Finding | Commit | What changed |
|---------|--------|--------------|
| SV-01 / BE-01 | ce6b925 | The reset is bound to the Keycloak subject stored on the recovery row (`expectedUserId`); accounts in deletion are excluded. |
| AU-02 | 1b45f86 | At most 10 wrong codes per account and purpose in 24 hours (`otp_failures`, migration 0035). |
| AU-02, recovery lockout (review round 3) | see "AU-02 for recovery: no outsider lockout" | For `recovery` the cap counts per account and requesting network, and a guesser at its cap never spends a pending code. |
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

## AU-02 for recovery: no outsider lockout

**Problem (security review, round 3).** `/recovery/request` and `/recovery/confirm` are unauthenticated and
keyed by the address in the body. The AU-02 counter was per account (`u:<id>`, or `k:<keycloak id>` for a
Keycloak-only challenge), and at 10 failures `checkOtp` burned the pending code. Anyone who knew an address
could have a code issued, guess wrong 10 times and lock a passkey-only owner out of recovery for 24 hours,
every day.

**Decision.** Keep the cumulative cap, change who it is counted against, for the `recovery` purpose only
(login, e-mail verification and password change are asked by the signed-in owner and keep the account cap):

- Failures count per (account, requester). The requester is an HMAC, keyed with `OTP_SECRET`, of the client
  network as the rate limiter derives it (`middleware/client-ip.ts`: `TRUSTED_PROXY_HOPS`, IPv6 by /64;
  `auth/otp-requester.ts`). Row subject: `<account subject>|r:<hash>`. No address is stored, and without the
  secret the hash cannot be matched back to one.
- A requester at 10 failures in its 24-hour window is refused before a guess is reserved, and the pending
  code is left alone: failures recorded before a code was issued, by someone who may not be the owner,
  never burn it. The per-code limit (5 guesses) and the hourly issue cap (5 codes) are unchanged.
- The account row still holds the total across requesters. Once it passes 50 in its window, a requester that
  already failed 3 times is locked too. Spreading guesses over many networks then buys at most 50 plus 3 per
  network, and never more than the 600 a day the per-code and hourly caps allow; a network with fewer than 3
  failures (the owner's, unless it is the attacker's own) always keeps its guesses.
- Ended windows are purged with the stale codes (`deleteStaleOtps`), and the account deletion erases the
  per-network rows by prefix. No migration: the subject column already takes up to 255 characters, and an
  older image reading only the account row falls back to the old account-wide behaviour.

**Accepted limits.** An attacker on the owner's own network (same IPv4 address or IPv6 /64, a shared NAT or
CGNAT) still shares the owner's allowance. Without `TRUSTED_PROXY_HOPS` behind the proxy every client looks
like the proxy and shares one bucket, as for the rate limits (`docs/SELF-HOSTING.md`). The per-address rate
limit on `/recovery/confirm` (10 per 15 minutes) can still slow the owner while someone floods it; it resets
on its own. The codes are mailed only to the owner, so a guesser never sees the code it tries to guess.

Tests: `tests/adversarial/recovery.test.ts`, describe "AU-02 without outsider lockout" (10 wrong guesses from
one network, then the right code from another succeeds and the attacker network stays locked; the same for a
Keycloak-only challenge; the spread-attack threshold).

## AU-02 follow-up

When the 10-failure limit is reached the API answers the same 400 `invalid_code` as a wrong code; the
account owner is not told. A short
notice mail ("someone tried codes for your account") is a reasonable addition but needs copy in both
languages; left for the UX wave.
