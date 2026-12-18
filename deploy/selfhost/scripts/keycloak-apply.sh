#!/usr/bin/env bash
# Create or update the japan-trip realm on the self-hosted Keycloak with
# Terraform: terraform/keycloak with profile = "production" (its
# preconditions refuse any local-only setting). Safe to re-run: no
# changes = nothing applied.
#
#   ./scripts/keycloak-apply.sh            # plan, ask, apply
#   ./scripts/keycloak-apply.sh --yes      # apply without asking
#   ./scripts/keycloak-apply.sh --dry-run  # plan only, change nothing
#
# Values passed from .env (everything else is the production profile:
# brute-force lockouts, password policy, no test users):
#   - app_origins [FRONTEND_ORIGIN], app_base_path FRONTEND_BASE_PATH/ (exact
#     redirect pages, no wildcards); with FRONTEND_MODE=selfhost the primary is https://PUBLIC_HOST/
#     and the old Pages site goes to extra_app_urls (also FRONTEND_ORIGIN_EXTRA): every login page
#     is registered on each site with its own base path (docs/SELF-HOSTING.md "Hosting the frontend")
#   - ssl_required = all, webauthn_rp_id = the Keycloak host name
#   - Keycloak emails through SMTP_* and the one sender MAIL_FROM / MAIL_FROM_NAME from .env
#     (EMAIL_FROM / SMTP_FROM are old aliases; all must agree)
#   - registration_allowed = REGISTRATION_ENABLED (default false), optional
#     reCAPTCHA (RECAPTCHA_SITE_KEY, secret via TF_VAR_recaptcha_secret_key)
#   - the owner's console account (OWNER_ADMIN_USERNAME / OWNER_ADMIN_PASSWORD, both or neither):
#     a MASTER-realm user with the realm role "admin" (any action on any realm in the admin console,
#     reachable only on 127.0.0.1:KC_ADMIN_PORT). The username goes to the tfvars file, the password
#     only through TF_VAR_owner_admin_password; it is applied when the user is created and it is
#     kept in Terraform state (mode 700/600). See docs/SELF-HOSTING.md "Admin console".
#   - opt-in "Remember me" and session lengths: REMEMBER_ME, SSO_SESSION_IDLE_TIMEOUT,
#     SSO_SESSION_MAX_LIFESPAN, SSO_SESSION_IDLE_REMEMBER_ME, SSO_SESSION_MAX_REMEMBER_ME
#     (empty = unchanged defaults; see .env.example)
#   - MASTER_PASSKEYS_ENABLED=true (default false): passkeys for the master realm / admin console,
#     additive to the password login (docs/SELF-HOSTING.md "Passkey for the console")
#   - MASTER_MFA_FLOW_ENABLED=true and MASTER_BROWSER_FLOW_VERSION=v2 (defaults false and v1): a second factor
#     required for the admin console, cloned flow plus pointer (docs/security/mfa-master-realm.md)
#   - STEPUP_FLOW_ENABLED=true and BROWSER_FLOW_VERSION=v2 (defaults false and v1): the realm's browser flow with a
#     passkey step at Level of Authentication 2 (acr_values=2), cloned flow plus pointer; v2 also sets acr.loa.map
#     (roadmap 03, docs/security/stepup-acr-runbook.md; lab realm first)
#   - DELETE_CREDENTIAL_ACTION_ENABLED=true (default false): turns Keycloak's delete_credential action back on.
#     It is OFF by default since the backend deletes passkeys itself (DELETE /api/users/me/passkeys/:id, with the
#     "never the last one" rule), so a direct kc_action link cannot remove the last passkey. Run this only after
#     the backend and frontend that use that route are up; true is the rollback (ID-D05,
#     docs/design/PASSKEY-LAST-DELETE.md; what a real realm does with the disabled action is UNVERIFIED)
#   - WEBAUTHN_DISCOVERABLE_CREDENTIAL=true only after upgrading Keycloak to >= 26.7.0
#   - refresh-token rotation (on by default): REVOKE_REFRESH_TOKEN, REFRESH_TOKEN_MAX_REUSE
#   - PASSWORD_CHANGE_MAX_AUTH_AGE (seconds, default 120): kc_action=UPDATE_PASSWORD asks for a
#     new sign-in when the last one is older than this (0 = once the sign-in is a second old)
#   - SECURITY_NOTICE_EMAILS (default true): Keycloak mails the owner when a password or passkey is
#     changed or removed on Keycloak's own pages (the backend mails about the changes it makes itself);
#     false removes the realm's `email` event listener. docs/SELF-HOSTING.md "Security notices"
#   - writes the travelmap-recovery client secret to .env
#     (KEYCLOAK_RECOVERY_CLIENT_SECRET, never printed) for the backend
#
# Talks to Keycloak on http://127.0.0.1:KC_ADMIN_PORT/auth (never through the
# public URL, where the admin API is blocked). Uses `terraform` if installed,
# otherwise the official Terraform image. State lives in
# deploy/selfhost/state/terraform/keycloak (back it up; backup.sh does).
#
# Fails closed: if the plan destroys or replaces anything (e.g. protocol mappers or a
# role), nothing is applied. Read the plan (state/terraform/keycloak/plan.txt); only if the destroys
# are intended, re-run with ALLOW_DESTROY=1.
set -euo pipefail
# shellcheck source=SCRIPTDIR/lib/common.sh
. "$(dirname "$0")/lib/common.sh"

ASSUME_YES=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument '$1' (see --help)" ;;
  esac
done

load_config
require_secrets

TF_SRC="$REPO_DIR/terraform/keycloak"
STATE_DIR="${SELFHOST_STATE_DIR:-$SELFHOST_DIR/state}"
# Same layout as the repo (terraform/keycloak reads ../../config/deploy-defaults.json).
WORK="$STATE_DIR/terraform/keycloak"
KC_LOCAL_URL="http://127.0.0.1:${KC_ADMIN_PORT}/auth"
TERRAFORM_IMAGE="${TERRAFORM_IMAGE:-public.ecr.aws/hashicorp/terraform:1.9.8}"
REALM="$KEYCLOAK_REALM"

# --- Email settings for Keycloak ------------------------------------------------
smtp_host="${SMTP_HOST:-}"; smtp_port="${SMTP_PORT:-587}"; smtp_secure="${SMTP_SECURE:-starttls}"
smtp_user="${SMTP_USER:-}"; smtp_pass="${SMTP_PASS:-}"
if [ "${EMAIL_PROVIDER:-}" = resend ] && [ -z "$smtp_user" ] && [ -n "${RESEND_API_KEY:-}" ]; then
  # Resend's SMTP relay uses the same API key.
  smtp_host=smtp.resend.com; smtp_port=465; smtp_secure=tls; smtp_user=resend; smtp_pass="$RESEND_API_KEY"
fi
[ -n "$smtp_host" ] && [ -n "$smtp_user" ] && [ -n "$smtp_pass" ] \
  || die "Keycloak needs SMTP to send verification emails: set SMTP_HOST, SMTP_USER, SMTP_PASS in .env (or EMAIL_PROVIDER=resend + RESEND_API_KEY)."
[ -n "${MAIL_FROM_ADDRESS:-}" ] || die "Set MAIL_FROM (and MAIL_FROM_NAME) in .env: the one sender for Keycloak and the backend."
# resolve_mail_sender (lib/common.sh) already checked MAIL_FROM / EMAIL_FROM / SMTP_FROM agree.
smtp_from="$MAIL_FROM_ADDRESS"; smtp_from_name="$MAIL_FROM_DISPLAY_NAME"
case "$smtp_secure" in
  tls) smtp_ssl=true; smtp_starttls=false ;;
  starttls) smtp_ssl=false; smtp_starttls=true ;;
  *) die "SMTP_SECURE must be starttls or tls for Keycloak in production (got '$smtp_secure')." ;;
esac
[[ "$smtp_port" =~ ^[0-9]{1,5}$ ]] || die "SMTP_PORT must be a number (got '$smtp_port')."

# --- Open sign-up (docs/SELF-HOSTING.md "Open sign-up") ------------------------
registration="${REGISTRATION_ENABLED:-false}"
case "$registration" in
  true|false) ;;
  *) die "REGISTRATION_ENABLED must be true or false (got '$registration')." ;;
esac
recaptcha_site_key="${RECAPTCHA_SITE_KEY:-}"
if { [ -n "$recaptcha_site_key" ] && [ -z "${RECAPTCHA_SECRET_KEY:-}" ]; } \
   || { [ -z "$recaptcha_site_key" ] && [ -n "${RECAPTCHA_SECRET_KEY:-}" ]; }; then
  die "Set both RECAPTCHA_SITE_KEY and RECAPTCHA_SECRET_KEY in .env, or neither."
fi

# --- Owner console account (docs/SELF-HOSTING.md "Admin console") -----------------------------
# Both or neither. Empty = no account (the bootstrap `admin` stays the only console user).
owner_admin_user="${OWNER_ADMIN_USERNAME:-}"
owner_admin_pass="${OWNER_ADMIN_PASSWORD:-}"
owner_admin_email="${OWNER_ADMIN_EMAIL:-}"
if [ -n "$owner_admin_user" ] || [ -n "$owner_admin_pass" ]; then
  [ -n "$owner_admin_user" ] && [ -n "$owner_admin_pass" ] \
    || die "Set both OWNER_ADMIN_USERNAME and OWNER_ADMIN_PASSWORD in .env, or neither (only one of them is set)."
  [[ "$owner_admin_user" =~ ^[a-z0-9][a-z0-9._-]{2,63}$ ]] \
    || die "OWNER_ADMIN_USERNAME must be 3-64 characters: lowercase letters, digits, '.', '_' or '-', starting with a letter or digit."
  [ "$owner_admin_user" != admin ] \
    || die "OWNER_ADMIN_USERNAME must not be 'admin': that is Keycloak's bootstrap account. Pick your own name."
  [ "${#owner_admin_pass}" -ge 14 ] \
    || die "OWNER_ADMIN_PASSWORD must be at least 14 characters (a long passphrase is fine)."
  case "$owner_admin_pass" in
    *[[:cntrl:]]*) die "OWNER_ADMIN_PASSWORD must not contain control characters or line breaks." ;;
  esac
  case "${owner_admin_pass,,}" in
    *"$owner_admin_user"*) die "OWNER_ADMIN_PASSWORD must not contain the username." ;;
  esac
  [ "$owner_admin_pass" != "$KC_ADMIN_PASSWORD" ] \
    || die "OWNER_ADMIN_PASSWORD must differ from KC_ADMIN_PASSWORD (the bootstrap admin's)."
  [ -z "$owner_admin_email" ] || [[ "$owner_admin_email" =~ ^[^@[:space:]\"]+@[^@[:space:]\"]+$ ]] \
    || die "OWNER_ADMIN_EMAIL must look like an e-mail address (or be empty)."
elif [ -n "$owner_admin_email" ]; then
  die "OWNER_ADMIN_EMAIL is set without OWNER_ADMIN_USERNAME / OWNER_ADMIN_PASSWORD."
fi

# --- Sessions / "Remember me" (opt-in; docs/SELF-HOSTING.md "Keeping people signed in") ----
remember_me="${REMEMBER_ME:-false}"
case "$remember_me" in
  true|false) ;;
  *) die "REMEMBER_ME must be true or false (got '$remember_me')." ;;
esac
for v in SSO_SESSION_IDLE_TIMEOUT SSO_SESSION_MAX_LIFESPAN SSO_SESSION_IDLE_REMEMBER_ME SSO_SESSION_MAX_REMEMBER_ME; do
  [[ -z "${!v:-}" || "${!v}" =~ ^[1-9][0-9]{0,5}[smh]$ ]] \
    || die "$v must look like 30m, 10h or 720h (seconds, minutes or hours; no days: 30 days is 720h). Got '${!v}'."
done
if [ "$remember_me" = true ] && { [ -z "${SSO_SESSION_IDLE_REMEMBER_ME:-}" ] || [ -z "${SSO_SESSION_MAX_REMEMBER_ME:-}" ]; }; then
  die "REMEMBER_ME=true needs SSO_SESSION_IDLE_REMEMBER_ME and SSO_SESSION_MAX_REMEMBER_ME in .env (recommended: 720h and 2160h)."
fi

# --- Security notices (KC-EVENTS-01; docs/SELF-HOSTING.md "Security notices") ----
# The compose file starts Keycloak with the e-mail listener limited to credential changes
# (KC_SPI_EVENTS_LISTENER__EMAIL__INCLUDE_EVENTS); this switch only adds or removes the listener.
security_notice_emails="${SECURITY_NOTICE_EMAILS:-true}"
case "$security_notice_emails" in
  true|false) ;;
  *) die "SECURITY_NOTICE_EMAILS must be true or false (got '$security_notice_emails')." ;;
esac

# --- Refresh-token rotation (on by default; docs/SELF-HOSTING.md "Keeping people signed in") ----
[[ -z "${PASSWORD_CHANGE_MAX_AUTH_AGE:-}" || "$PASSWORD_CHANGE_MAX_AUTH_AGE" =~ ^[0-9]{1,4}$ ]] \
  || die "PASSWORD_CHANGE_MAX_AUTH_AGE must be a whole number of seconds (0 = ask once the sign-in is a second old, default 120). Got '$PASSWORD_CHANGE_MAX_AUTH_AGE'."
revoke_refresh_token="${REVOKE_REFRESH_TOKEN:-true}"
case "$revoke_refresh_token" in
  true|false) ;;
  *) die "REVOKE_REFRESH_TOKEN must be true or false (got '$revoke_refresh_token')." ;;
esac
[[ -z "${REFRESH_TOKEN_MAX_REUSE:-}" || "$REFRESH_TOKEN_MAX_REUSE" =~ ^[0-3]$ ]] \
  || die "REFRESH_TOKEN_MAX_REUSE must be a whole number from 0 to 3 (empty = 1 while rotating). Got '$REFRESH_TOKEN_MAX_REUSE'."
if [ "$revoke_refresh_token" = false ] && [ -n "${REFRESH_TOKEN_MAX_REUSE:-}" ] && [ "$REFRESH_TOKEN_MAX_REUSE" != 0 ]; then
  die "REFRESH_TOKEN_MAX_REUSE has no effect unless REVOKE_REFRESH_TOKEN=true."
fi

# Passkey attribute: discoverable_credential needs Keycloak >= 26.7.0 (the image is pinned in keycloak/Dockerfile).
discoverable_credential="${WEBAUTHN_DISCOVERABLE_CREDENTIAL:-false}"
case "$discoverable_credential" in
  true|false) ;;
  *) die "WEBAUTHN_DISCOVERABLE_CREDENTIAL must be true or false (got '$discoverable_credential')." ;;
esac

# MASTER-PASSKEY-01: opt-in passkeys for the master realm (admin console). Default false: the master
# realm is not touched. Needs the one-time import described in docs/SELF-HOSTING.md "Passkey for the
# console"; the rp id is the same host as PASSKEY_RP_ID. The bootstrap admin keeps its password login
# and this script keeps using the admin-cli password grant (the direct-grant flow, never edited here).
master_passkeys="${MASTER_PASSKEYS_ENABLED:-false}"
case "$master_passkeys" in
  true|false) ;;
  *) die "MASTER_PASSKEYS_ENABLED must be true or false (got '$master_passkeys')." ;;
esac

# MASTER-MFA-01: second factor required for the admin console (docs/security/mfa-master-realm.md). Two switches, off
# by default: MASTER_MFA_FLOW_ENABLED creates the cloned flow master-browser-passkey-v2 (unbound), and
# MASTER_BROWSER_FLOW_VERSION is the one pointer (v1 = today's flow, v2 = the clone; rollback = v1). The direct grant
# flow this script signs in with is never touched.
master_mfa_flow="${MASTER_MFA_FLOW_ENABLED:-false}"
case "$master_mfa_flow" in
  true|false) ;;
  *) die "MASTER_MFA_FLOW_ENABLED must be true or false (got '$master_mfa_flow')." ;;
esac
master_flow_version="${MASTER_BROWSER_FLOW_VERSION:-v1}"
case "$master_flow_version" in
  v1|v2) ;;
  *) die "MASTER_BROWSER_FLOW_VERSION must be v1 or v2 (got '$master_flow_version')." ;;
esac
if [ "$master_mfa_flow" = true ] && [ "$master_passkeys" != true ]; then
  die "MASTER_MFA_FLOW_ENABLED=true needs MASTER_PASSKEYS_ENABLED=true (the master realm is managed only then). docs/security/mfa-master-realm.md"
fi
if [ "$master_flow_version" = v2 ] && [ "$master_mfa_flow" != true ]; then
  die "MASTER_BROWSER_FLOW_VERSION=v2 needs MASTER_MFA_FLOW_ENABLED=true: create the v2 flow (one apply), then move the pointer (another apply). docs/security/mfa-master-realm.md"
fi

# ID-D05: Keycloak's delete_credential action is switched off unless the owner turns it back on (rollback).
delete_credential_enabled="${DELETE_CREDENTIAL_ACTION_ENABLED:-false}"
case "$delete_credential_enabled" in
  true|false) ;;
  *) die "DELETE_CREDENTIAL_ACTION_ENABLED must be true or false (got '$delete_credential_enabled')." ;;
esac

# Roadmap 03: step-up with ACR (Level of Authentication) before deleting the account or a passkey
# (docs/security/stepup-acr-runbook.md). Two switches, off by default: STEPUP_FLOW_ENABLED creates the cloned flow
# browser-passkey-v2 (unbound), and BROWSER_FLOW_VERSION is the one pointer (v1 = today's flow, v2 = the clone plus the
# realm's acr.loa.map; rollback = v1). Lab realm first.
stepup_flow="${STEPUP_FLOW_ENABLED:-false}"
case "$stepup_flow" in
  true|false) ;;
  *) die "STEPUP_FLOW_ENABLED must be true or false (got '$stepup_flow')." ;;
esac
browser_flow_version="${BROWSER_FLOW_VERSION:-v1}"
case "$browser_flow_version" in
  v1|v2) ;;
  *) die "BROWSER_FLOW_VERSION must be v1 or v2 (got '$browser_flow_version')." ;;
esac
if [ "$browser_flow_version" = v2 ] && [ "$stepup_flow" != true ]; then
  die "BROWSER_FLOW_VERSION=v2 needs STEPUP_FLOW_ENABLED=true: create the v2 flow (one apply), then move the pointer (another apply). docs/security/stepup-acr-runbook.md"
fi

# --- Client URLs: the production realm must never point at localhost -----------------
# The client's base URL feeds Keycloak's "Back to application" link (e.g. on the
# "Registration not allowed" page) and the login footer.
case "$FRONTEND_ORIGIN" in
  https://localhost*|https://127.*|https://\[::1\]*|http://*)
    die "FRONTEND_ORIGIN must be the public https origin of the app (got '$FRONTEND_ORIGIN'), never localhost or plain http: Keycloak's \"Back to application\" link is built from it." ;;
esac

# --- Terraform runner -------------------------------------------------------------
tf() {
  if command -v terraform >/dev/null 2>&1 && [ "${USE_TERRAFORM_IMAGE:-0}" != 1 ]; then
    # The Keycloak provider also reads KEYCLOAK_* from the environment (e.g.
    # KEYCLOAK_REALM would make it log in to japan-trip instead of master).
    (cd "$WORK" && env -u KEYCLOAK_REALM -u KEYCLOAK_URL -u KEYCLOAK_CLIENT_ID \
      -u KEYCLOAK_CLIENT_SECRET -u KEYCLOAK_USER -u KEYCLOAK_PASSWORD terraform "$@")
  else
    docker run --rm -i --network host --user "$(id -u):$(id -g)" \
      -v "$STATE_DIR:/state" -w /state/terraform/keycloak -e HOME=/state/terraform/keycloak \
      -e TF_IN_AUTOMATION=1 \
      -e TF_VAR_kc_url -e TF_VAR_kc_admin_user -e TF_VAR_kc_admin_pass \
      -e TF_VAR_smtp_password -e TF_VAR_recaptcha_secret_key -e TF_VAR_owner_admin_password \
      "$TERRAFORM_IMAGE" "$@"
  fi
}

json_str() {
  local s="$1"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"
  printf '"%s"' "$s"
}

# --- Keycloak reachable? -------------------------------------------------------
step "Checking Keycloak at $KC_LOCAL_URL"
if ! curl -fsS --max-time 10 -o /dev/null "$KC_LOCAL_URL/realms/master"; then
  die "Keycloak does not answer on $KC_LOCAL_URL. Run ./scripts/deploy.sh first (and check ./scripts/status.sh)."
fi
ok "Keycloak answers"

# The state holds the Terraform-managed secrets (the recovery client secret, the SMTP password and
# the owner admin's initial password) in clear text: only the owner may read any of it.
lock_state() {
  [ -d "$WORK" ] || return 0
  chmod 700 "$STATE_DIR" "$STATE_DIR/terraform" "$WORK" 2>/dev/null || true
  [ ! -d "$WORK/.terraform" ] || chmod -R go-rwx "$WORK/.terraform" 2>/dev/null || true
  local f
  for f in "$WORK"/terraform.tfstate* "$WORK"/*.tfplan "$WORK"/plan.txt "$WORK"/production.auto.tfvars.json; do
    [ ! -e "$f" ] || chmod 600 "$f" 2>/dev/null || true
  done
}
trap lock_state EXIT

# --- Work directory ----------------------------------------------------------------
step "Preparing Terraform work directory $WORK"
mkdir -p "$WORK" "$STATE_DIR/config"
chmod 700 "$STATE_DIR" "$STATE_DIR/terraform" "$WORK"
# Older versions kept the state one level up (state/terraform): move it once.
legacy="$STATE_DIR/terraform"
if [ -f "$legacy/terraform.tfstate" ] && [ ! -f "$WORK/terraform.tfstate" ]; then
  say "  moving Terraform state from $legacy to $WORK"
  for f in terraform.tfstate terraform.tfstate.backup .terraform .terraform.lock.hcl; do
    [ -e "$legacy/$f" ] && mv "$legacy/$f" "$WORK/"
  done
  rm -f "$legacy"/*.tf "$legacy"/*.tfvars.json "$legacy"/plan.txt "$legacy"/*.tfplan
fi
# Refresh the .tf files (repo may have changed); keep state and provider cache.
# (This also removes the selfhost_*.tf override files older versions copied here.)
find "$WORK" -maxdepth 1 -name '*.tf' -delete
rm -f "$WORK/selfhost.auto.tfvars.json"
cp "$TF_SRC"/*.tf "$WORK"/
[ -f "$TF_SRC/.terraform.lock.hcl" ] && cp "$TF_SRC/.terraform.lock.hcl" "$WORK"/
cp "$REPO_DIR/config/deploy-defaults.json" "$STATE_DIR/config/"

# Non-secret values in a file; secrets only in the environment.
umask 077
base_path="${FRONTEND_BASE_PATH%/}/"
{
  printf '{\n'
  printf '  "profile": "production",\n'
  printf '  "kc_url": %s,\n' "$(json_str "$KC_LOCAL_URL")"
  printf '  "kc_admin_user": "admin",\n'
  printf '  "ssl_required": "all",\n'
  printf '  "app_origins": [%s],\n' "$(json_str "$FRONTEND_ORIGIN")"
  printf '  "app_base_path": %s,\n' "$(json_str "$base_path")"
  # HOST-FE-01: further frontends, exact URLs with their own base path (FRONTEND_MODE=selfhost keeps
  # the old Pages site here; FRONTEND_ORIGIN_EXTRA adds more). Validated in derive_frontend.
  extra_json=""
  for extra_url in ${FRONTEND_EXTRA_URLS:-}; do extra_json="${extra_json:+$extra_json, }$(json_str "$extra_url")"; done
  printf '  "extra_app_urls": [%s],\n' "$extra_json"
  printf '  "webauthn_rp_id": %s,\n' "$(json_str "$PASSKEY_RP_ID")"
  printf '  "smtp_host": %s,\n' "$(json_str "$smtp_host")"
  printf '  "smtp_port": %s,\n' "$smtp_port"
  printf '  "smtp_from": %s,\n' "$(json_str "$smtp_from")"
  printf '  "smtp_from_display_name": %s,\n' "$(json_str "$smtp_from_name")"
  printf '  "smtp_user": %s,\n' "$(json_str "$smtp_user")"
  printf '  "smtp_ssl": %s,\n' "$smtp_ssl"
  printf '  "smtp_starttls": %s,\n' "$smtp_starttls"
  printf '  "registration_allowed": %s,\n' "$registration"
  printf '  "remember_me": %s,\n' "$remember_me"
  # Only what .env sets: empty keeps the Terraform default (current behaviour).
  [ -z "${SSO_SESSION_IDLE_TIMEOUT:-}" ] || printf '  "sso_session_idle_timeout": %s,\n' "$(json_str "$SSO_SESSION_IDLE_TIMEOUT")"
  [ -z "${SSO_SESSION_MAX_LIFESPAN:-}" ] || printf '  "sso_session_max_lifespan": %s,\n' "$(json_str "$SSO_SESSION_MAX_LIFESPAN")"
  [ -z "${SSO_SESSION_IDLE_REMEMBER_ME:-}" ] || printf '  "sso_session_idle_timeout_remember_me": %s,\n' "$(json_str "$SSO_SESSION_IDLE_REMEMBER_ME")"
  [ -z "${SSO_SESSION_MAX_REMEMBER_ME:-}" ] || printf '  "sso_session_max_lifespan_remember_me": %s,\n' "$(json_str "$SSO_SESSION_MAX_REMEMBER_ME")"
  [ -z "${PASSWORD_CHANGE_MAX_AUTH_AGE:-}" ] || printf '  "password_change_max_auth_age": %s,\n' "$PASSWORD_CHANGE_MAX_AUTH_AGE"
  [ -z "$owner_admin_user" ] || printf '  "owner_admin_username": %s,\n' "$(json_str "$owner_admin_user")"
  [ -z "$owner_admin_email" ] || printf '  "owner_admin_email": %s,\n' "$(json_str "$owner_admin_email")"
  printf '  "webauthn_discoverable_credential": %s,\n' "$discoverable_credential"
  printf '  "master_passkeys_enabled": %s,\n' "$master_passkeys"
  printf '  "master_mfa_flow_enabled": %s,\n' "$master_mfa_flow"
  printf '  "master_browser_flow_version": %s,\n' "$(json_str "$master_flow_version")"
  printf '  "delete_credential_action_enabled": %s,\n' "$delete_credential_enabled"
  printf '  "stepup_flow_enabled": %s,\n' "$stepup_flow"
  printf '  "browser_flow_version": %s,\n' "$(json_str "$browser_flow_version")"
  printf '  "revoke_refresh_token": %s,\n' "$revoke_refresh_token"
  printf '  "security_notice_emails": %s,\n' "$security_notice_emails"
  [ -z "${REFRESH_TOKEN_MAX_REUSE:-}" ] || printf '  "refresh_token_max_reuse": %s,\n' "$REFRESH_TOKEN_MAX_REUSE"
  printf '  "recaptcha_site_key": %s\n' "$(json_str "$recaptcha_site_key")"
  printf '}\n'
} > "$WORK/production.auto.tfvars.json"

export TF_VAR_kc_url="$KC_LOCAL_URL" TF_VAR_kc_admin_user=admin TF_VAR_kc_admin_pass="$KC_ADMIN_PASSWORD"
export TF_VAR_smtp_password="$smtp_pass"
# Terraform's null (no captcha) when unset; the secret never goes into a file.
if [ -n "${RECAPTCHA_SECRET_KEY:-}" ]; then export TF_VAR_recaptcha_secret_key="$RECAPTCHA_SECRET_KEY"; fi
# The owner admin's password: environment only, never a file or a log line. Clear any stray value
# from the caller's shell so an unset OWNER_ADMIN_* really means "no account".
unset TF_VAR_owner_admin_password
if [ -n "$owner_admin_pass" ]; then
  export TF_VAR_owner_admin_password="$owner_admin_pass"
  say "  owner console account: '$owner_admin_user' (master realm, role admin; password not shown)"
fi
lock_state

step "terraform init"
tf init -input=false -no-color >/dev/null
ok "initialised"

in_state() { tf state list 2>/dev/null | grep -qx "$1"; }

# --- First run on an empty Keycloak ------------------------------------------------
# Creating the realm also creates Keycloak's built-in client-scope mappers,
# which mappers.tf manages; they must be imported, not created (409 otherwise).
if ! in_state keycloak_realm.japan_trip; then
  realm_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$KC_LOCAL_URL/realms/$REALM")"
  if [ "$realm_code" = 200 ]; then
    die "Realm '$REALM' exists in Keycloak but not in Terraform state ($WORK). Restore state/terraform from a backup, or import it: see docs/SELF-HOSTING.md 'Keycloak state lost'."
  fi
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] would create realm '$REALM', import its built-in mappers, then apply everything."
    exit 0
  fi
  step "Creating realm '$REALM' (first run)"
  tf apply -input=false -no-color -auto-approve -target=keycloak_realm.japan_trip >/dev/null
  ok "realm created"
fi

import_builtin_mappers() {
  local token scopes
  token="$(printf '%s' "$KC_ADMIN_PASSWORD" | curl -fsS --max-time 15 \
    --data-urlencode client_id=admin-cli --data-urlencode username=admin \
    --data-urlencode password@- --data-urlencode grant_type=password \
    "$KC_LOCAL_URL/realms/master/protocol/openid-connect/token" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')" \
    || die "Could not get an admin token from Keycloak (wrong KC_ADMIN_PASSWORD?)."
  api() { curl -fsS --max-time 15 -H "Authorization: Bearer $token" "$KC_LOCAL_URL/admin/realms/$REALM$1"; }
  scopes="$(api /client-scopes)"
  local resource scope mapper scope_id mapper_id
  while read -r resource scope mapper; do
    mapper="${mapper//_/ }"
    in_state "$resource" && continue
    scope_id="$(printf '%s' "$scopes" | python3 -c 'import json,sys; n=sys.argv[1]; print(next(s["id"] for s in json.load(sys.stdin) if s["name"]==n))' "$scope")"
    mapper_id="$(api "/client-scopes/$scope_id/protocol-mappers/models" \
      | python3 -c 'import json,sys; n=sys.argv[1]; print(next((m["id"] for m in json.load(sys.stdin) if m["name"]==n), ""))' "$mapper")"
    if [ -n "$mapper_id" ]; then
      say "  import $resource"
      tf import -input=false -no-color "$resource" "$REALM/client-scope/$scope_id/$mapper_id" >/dev/null
    fi
  done <<'EOF'
keycloak_openid_user_property_protocol_mapper.profile_username profile username
keycloak_openid_full_name_protocol_mapper.profile_full_name profile full_name
keycloak_openid_user_property_protocol_mapper.email_claim email email
keycloak_openid_user_property_protocol_mapper.email_verified email email_verified
EOF
}

if [ "$DRY_RUN" != 1 ]; then
  step "Importing Keycloak's built-in mappers (only those not yet in state)"
  import_builtin_mappers
  ok "mappers in state"
fi

# The backend's travelmap-recovery secret goes from Terraform state straight into
# .env (mode 600), never to the terminal. The backend reads it at start: if it
# changed, ./scripts/deploy.sh (or compose up -d backend) restarts it.
store_recovery_secret() {
  local secret
  secret="$(tf output -raw recovery_client_secret 2>/dev/null)" || secret=""
  if [ -z "$secret" ]; then
    warn "No travelmap-recovery secret in the Terraform outputs; e-mail recovery stays off."
  else
    [[ "$secret" =~ ^[A-Za-z0-9_-]+$ ]] || die "Unexpected travelmap-recovery secret format; not written to .env."
    case "$(env_put "$ENV_FILE" KEYCLOAK_RECOVERY_CLIENT_SECRET "$secret")" in
      same) ok "travelmap-recovery secret already in $ENV_FILE" ;;
      *) ok "travelmap-recovery secret written to $ENV_FILE (not shown). Restart the backend: ./scripts/deploy.sh" ;;
    esac
  fi
  store_agent_secret
}

# The planner agent's tplan-agent-runtime secret (Terraform agent_token_exchange = true, roadmap ficha 05) goes the same
# way into AGENT_TOKEN_EXCHANGE_CLIENT_SECRET, and the first time AGENT_TOKEN_EXCHANGE=shadow is added: the agent
# exchanges and logs, a failure changes nothing for the person, and smoke.sh checks the exchange from then on.
# An AGENT_TOKEN_EXCHANGE line already in .env (off, shadow or on) is the owner's and is never touched.
# docs/security/agent-token-exchange-runbook.md
store_agent_secret() {
  local secret
  secret="$(tf output -raw agent_runtime_client_secret 2>/dev/null)" || secret=""
  [ -n "$secret" ] && [ "$secret" != null ] || return 0
  [[ "$secret" =~ ^[A-Za-z0-9_-]+$ ]] || die "Unexpected tplan-agent-runtime secret format; not written to .env."
  case "$(env_put "$ENV_FILE" AGENT_TOKEN_EXCHANGE_CLIENT_SECRET "$secret")" in
    same) ok "tplan-agent-runtime secret already in $ENV_FILE" ;;
    *) ok "tplan-agent-runtime secret written to $ENV_FILE (not shown)" ;;
  esac
  if [ "$(env_put "$ENV_FILE" AGENT_TOKEN_EXCHANGE shadow --if-absent)" = written ]; then
    ok "AGENT_TOKEN_EXCHANGE=shadow added to $ENV_FILE. Restart the backend and check the exchange: ./scripts/deploy.sh --no-build"
  fi
}

# --- Plan / apply ---------------------------------------------------------------------
step "terraform plan"
set +e
tf plan -input=false -no-color -detailed-exitcode -out=selfhost.tfplan > "$WORK/plan.txt" 2>&1
plan_rc=$?
set -e
case "$plan_rc" in
  0) ok "No changes: Keycloak already matches the configuration."; rm -f "$WORK/selfhost.tfplan"
     [ "$DRY_RUN" = 1 ] || store_recovery_secret
     exit 0 ;;
  2) grep -E '^\s*(#|Plan:)' "$WORK/plan.txt" || true ;;
  *) cat "$WORK/plan.txt" >&2; die "terraform plan failed (full output above)." ;;
esac

# Fail closed on destroys. Normal updates only ever create or change things; a destroy
# or replacement (protocol mappers, roles, flows, clients...) is what a wrong plan looks
# like, and it is applied to the live login realm. Stop unless the operator, having read
# the plan, passes ALLOW_DESTROY=1.
guard_destroys() {
  local doomed
  doomed="$(tf show -json -no-color selfhost.tfplan 2>/dev/null | python3 -c '
import json, sys
try:
    plan = json.load(sys.stdin)
except ValueError:
    print("UNREADABLE"); sys.exit(0)
for rc in plan.get("resource_changes", []):
    actions = rc.get("change", {}).get("actions", [])
    if "delete" in actions:
        print(("replace  " if "create" in actions else "destroy  ") + rc["address"])
')" || doomed=UNREADABLE
  [ -n "$doomed" ] || return 0
  if [ "$doomed" = UNREADABLE ]; then
    doomed="(could not read the plan with 'terraform show -json'; assuming it destroys something)"
  fi
  warn "The plan DESTROYS or REPLACES live Keycloak objects:"
  printf '  %s\n' "$doomed" >&2
  if [ "${ALLOW_DESTROY:-0}" = 1 ]; then
    warn "ALLOW_DESTROY=1: continuing."
    return 0
  fi
  rm -f "$WORK/selfhost.tfplan"
  say "Full plan: $WORK/plan.txt"
  die "Refusing to continue: an update of this realm should not destroy anything (check docs/SELF-HOSTING.md, 'Keycloak plan shows destroys'). Send the plan, or re-run with ALLOW_DESTROY=1 if you read it and the destroys are intended."
}
guard_destroys

if [ "$DRY_RUN" = 1 ]; then
  ok "Dry run: the changes above were NOT applied. Full plan: $WORK/plan.txt"
  exit 0
fi
if [ "$ASSUME_YES" != 1 ]; then
  if [ -t 0 ]; then
    read -r -p "Apply these changes? [y/N] " answer
    case "$answer" in y|Y|yes|YES) ;; *) say "Not applied."; exit 1 ;; esac
  else
    die "Not a terminal: re-run with --yes to apply."
  fi
fi

step "terraform apply"
tf apply -input=false -no-color selfhost.tfplan | grep -E '^(Apply complete|Error)' || true
rm -f "$WORK/selfhost.tfplan"
store_recovery_secret

# Verify: issuer and a production redirect.
issuer="$(curl -fsS --max-time 10 "$KC_LOCAL_URL/realms/$REALM/.well-known/openid-configuration" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["issuer"])')"
[ "$issuer" = "$KC_PUBLIC_URL/realms/$REALM" ] || die "Issuer is '$issuer', expected '$KC_PUBLIC_URL/realms/$REALM'. Check KC_HOSTNAME (PUBLIC_HOST/DOMAIN in .env) and re-run deploy.sh."
ok "Realm '$REALM' applied. Issuer: $issuer"
