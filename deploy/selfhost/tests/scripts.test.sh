#!/usr/bin/env bash
# Unit tests for deploy/selfhost/scripts (no Docker daemon, no network):
# .env parsing, HOST_MODE/INGRESS derivation, the single mail sender, mail-test.sh
# and the status e-mail section, logs-report.sh/alert-hook.sh (RECOVERY-ALERT-01) against fake logs and stub curl/docker, smoke.sh against a fake local stack, backup.sh/restore.sh against a stateful fake docker, gen-secrets.sh, funnel.sh
# against a stub `tailscale`, and `docker compose config` for every mode when
# the docker CLI is available.
#
#   bash deploy/selfhost/tests/scripts.test.sh
#
# HOST-FE-01 (FRONTEND_MODE=selfhost) is covered here too: mode and extra-origin validation, the realm
# registration, compose/build wiring against a stub docker, update/deploy hooks, smoke.sh against a fake
# frontend, Caddy adapt, and (with a caddy binary) tests/frontend-static.test.sh against a real Caddy.
# shellcheck disable=SC2030,SC2031  # PATH is put in front of stubs inside subshells on purpose
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPTS="$HERE/../scripts"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export NO_COLOR=1
export SELFHOST_ENV_FILE="$WORK/.env"
export KC_ADMIN_GATE_DIR="$WORK/gate"  # the generated Caddy fragment never lands in the checkout
pass=0; failn=0
t_ok() { printf 'ok   %s\n' "$1"; pass=$((pass + 1)); }
t_fail() { printf 'FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '     %s\n' "$2"; failn=$((failn + 1)); }
expect_eq() { if [ "$2" = "$3" ]; then t_ok "$1"; else t_fail "$1" "expected '$2', got '$3'"; fi; }
expect_has() { case "$3" in *"$2"*) t_ok "$1" ;; *) t_fail "$1" "missing '$2' in: $3" ;; esac; }

base_env() {
  cat > "$WORK/.env" <<'EOF'
HOST_MODE=single-host
PUBLIC_HOST=legion-server.tailad4a36.ts.net
EMAIL_FROM=TravelMap <login@example.com>
QUOTED="double quoted"
SINGLE='single $quoted'
# comment
  # indented comment
POSTGRES_SUPERUSER_PASSWORD=CHANGE_ME_SECRET
APP_DB_PASSWORD=
KC_DB_PASSWORD=already-set
KC_ADMIN_PASSWORD=CHANGE_ME_SECRET
OTP_SECRET=CHANGE_ME_SECRET
EOF
  chmod 600 "$WORK/.env"
}

# Run derive_config in a subshell with extra KEY=VALUE overrides; print vars.
derive() {
  (
    for kv in "$@"; do export "${kv?}"; done
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"
    load_config >/dev/null
    printf '%s|%s|%s|%s|%s|%s|%s\n' "$KC_PUBLIC_URL" "$API_PUBLIC_URL" "$COMPOSE_PROFILES" \
      "$CADDY_CONFIG" "$TRUSTED_PROXY_HOPS" "$PASSKEY_RP_ID" "$ALLOWED_ORIGINS"
  ) 2>&1
}

# --- .env parsing -------------------------------------------------------------
base_env
out="$(
  # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
  . "$SCRIPTS/lib/common.sh"
  load_env_file "$WORK/.env"
  printf '%s|%s|%s' "$EMAIL_FROM" "$QUOTED" "$SINGLE"
)"
# shellcheck disable=SC2016  # the literal $quoted is the point
expect_eq "load_env_file keeps spaces/<> and strips quotes, never evaluates" \
  'TravelMap <login@example.com>|double quoted|single $quoted' "$out"
out="$(EMAIL_FROM=override bash -c '. "$1/lib/common.sh"; load_env_file "$2"; printf %s "$EMAIL_FROM"' _ "$SCRIPTS" "$WORK/.env")"
expect_eq "environment wins over .env (like docker compose)" override "$out"

# env_put: how keycloak-apply.sh writes the Keycloak client secrets and the agent's default mode into .env.
EP="$WORK/envput"; printf 'A=1\n# AGENT_TOKEN_EXCHANGE=off\nS=old\nB=2\n' > "$EP"; chmod 600 "$EP"
ep() { bash -c '. "$1/lib/common.sh"; env_put "$2" "$3" "$4" ${5:+"$5"}' _ "$SCRIPTS" "$EP" "$@"; }
expect_eq "env_put replaces a value" written "$(ep S new)"
expect_eq "  keeps the other lines and moves the key to the end" "A=1|# AGENT_TOKEN_EXCHANGE=off|B=2|S=new" "$(paste -sd'|' "$EP")"
expect_eq "  keeps the file mode 600" 600 "$(stat -c %a "$EP")"
expect_eq "env_put with the same value changes nothing" same "$(ep S new)"
expect_eq "env_put --if-absent ignores a commented-out line and adds the key" written "$(ep AGENT_TOKEN_EXCHANGE shadow --if-absent)"
expect_eq "env_put --if-absent never overrides the owner's line" kept "$(ep AGENT_TOKEN_EXCHANGE on --if-absent)"
expect_eq "  which stays as it was" shadow "$(sed -n 's/^AGENT_TOKEN_EXCHANGE=//p' "$EP")"
expect_eq "keycloak-apply.sh stores the agent secret only from the Terraform output, and the mode only if absent" 2 \
  "$(grep -cE 'tf output -raw agent_runtime_client_secret|env_put "\$ENV_FILE" AGENT_TOKEN_EXCHANGE shadow --if-absent' "$SCRIPTS/keycloak-apply.sh")"

# --- mode derivation ------------------------------------------------------------
expect_eq "single-host defaults" \
  "https://legion-server.tailad4a36.ts.net/auth|https://legion-server.tailad4a36.ts.net/api|local-proxy|single-host|2|legion-server.tailad4a36.ts.net|https://manudubo.github.io" \
  "$(derive)"
expect_eq "single-host strips a trailing dot from the tailscale name" \
  "https://legion-server.tailad4a36.ts.net/auth" "$(derive PUBLIC_HOST=legion-server.tailad4a36.ts.net. | cut -d'|' -f1)"
expect_has "single-host without PUBLIC_HOST fails" "needs PUBLIC_HOST" "$(derive PUBLIC_HOST=)"
expect_has "single-host rejects a URL as PUBLIC_HOST" "not a host name" "$(derive PUBLIC_HOST=https://x.ts.net)"
expect_has "single-host rejects INGRESS=caddy" "funnel only" "$(derive INGRESS=caddy)"
expect_eq "subdomains + cloudflared" \
  "https://auth.example.com/auth|https://api.example.com/api|local-proxy,cloudflared|subdomains-tunnel|2|auth.example.com|https://manudubo.github.io" \
  "$(derive HOST_MODE=subdomains DOMAIN=example.com CLOUDFLARE_TUNNEL_TOKEN=t)"
expect_has "cloudflared without token fails" "CLOUDFLARE_TUNNEL_TOKEN" "$(derive HOST_MODE=subdomains DOMAIN=example.com)"
expect_eq "subdomains + caddy" \
  "https://auth.example.com/auth|https://api.example.com/api|public-proxy|subdomains-https|1|auth.example.com|https://manudubo.github.io" \
  "$(derive HOST_MODE=subdomains DOMAIN=example.com INGRESS=caddy ACME_EMAIL=a@b.c)"
expect_has "caddy without ACME_EMAIL fails" "ACME_EMAIL" "$(derive HOST_MODE=subdomains DOMAIN=example.com INGRESS=caddy)"
expect_has "unknown HOST_MODE fails" "HOST_MODE must be" "$(derive HOST_MODE=both)"
expect_eq "TRUSTED_PROXY_HOPS can be overridden" 3 "$(derive TRUSTED_PROXY_HOPS=3 | cut -d'|' -f5)"

# --- gen-secrets.sh ---------------------------------------------------------------
base_env
out="$(SELFHOST_ENV_FILE="$WORK/.env" "$SCRIPTS/gen-secrets.sh" --dry-run)"
expect_has "dry-run lists placeholders and empty values" "POSTGRES_SUPERUSER_PASSWORD APP_DB_PASSWORD KC_ADMIN_PASSWORD OTP_SECRET" "$out"
expect_eq "dry-run changes nothing" 3 "$(grep -c CHANGE_ME_SECRET "$WORK/.env")"
out="$(SELFHOST_ENV_FILE="$WORK/.env" "$SCRIPTS/gen-secrets.sh")"
expect_eq "no placeholder left" 0 "$(grep -c CHANGE_ME "$WORK/.env")"
expect_eq "existing secret untouched" "KC_DB_PASSWORD=already-set" "$(grep '^KC_DB_PASSWORD=' "$WORK/.env")"
expect_eq "generated secrets are 64 hex chars" 4 "$(grep -cE '^(POSTGRES_SUPERUSER_PASSWORD|APP_DB_PASSWORD|KC_ADMIN_PASSWORD|OTP_SECRET)=[0-9a-f]{64}$' "$WORK/.env")"
expect_eq ".env stays mode 600" 600 "$(stat -c %a "$WORK/.env")"
case "$out" in *[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) t_fail "secret values never printed" "$out" ;; *) t_ok "secret values never printed" ;; esac
expect_eq "EMAIL_FROM line preserved" "EMAIL_FROM=TravelMap <login@example.com>" "$(grep '^EMAIL_FROM=' "$WORK/.env")"
before="$(cat "$WORK/.env")"
SELFHOST_ENV_FILE="$WORK/.env" "$SCRIPTS/gen-secrets.sh" >/dev/null
expect_eq "second run is a no-op" "$before" "$(cat "$WORK/.env")"
old="$(grep '^OTP_SECRET=' "$WORK/.env")"
SELFHOST_ENV_FILE="$WORK/.env" "$SCRIPTS/gen-secrets.sh" --rotate OTP_SECRET >/dev/null
new="$(grep '^OTP_SECRET=' "$WORK/.env")"
[ "$old" != "$new" ] && t_ok "--rotate replaces one secret" || t_fail "--rotate replaces one secret"
expect_eq "--rotate leaves the others" "KC_DB_PASSWORD=already-set" "$(grep '^KC_DB_PASSWORD=' "$WORK/.env")"
expect_has "--rotate rejects unknown names" "not one of" "$(SELFHOST_ENV_FILE="$WORK/.env" "$SCRIPTS/gen-secrets.sh" --rotate PATH 2>&1)"

# --- funnel.sh with a stub tailscale ----------------------------------------------------
mkdir -p "$WORK/bin"
cat > "$WORK/bin/tailscale" <<'EOF'
#!/usr/bin/env bash
echo "tailscale $*" >> "$TS_LOG"
case "$1 $2" in
  "status --json") printf '{"Self":{"DNSName":"%s."}}' "${TS_NAME:-legion-server.tailad4a36.ts.net}" ;;
  "serve status") cat "$TS_SERVE_JSON" ;;
  "funnel status") echo "(stub funnel status)" ;;
  "funnel --bg") exit 0 ;;
  "funnel --https=443") exit 0 ;;
  *) echo "unexpected: $*" >&2; exit 3 ;;
esac
EOF
chmod +x "$WORK/bin/tailscale"
cat > "$WORK/bin/curl" <<'EOF'
#!/usr/bin/env bash
printf 200
EOF
chmod +x "$WORK/bin/curl"
export TS_LOG="$WORK/ts.log" TS_SERVE_JSON="$WORK/serve.json"
H=legion-server.tailad4a36.ts.net
funnel() { PATH="$WORK/bin:$PATH" SELFHOST_ENV_FILE="$WORK/.env" "$SCRIPTS/funnel.sh" "$@" 2>&1; }
existing='"TCP":{"8443":{"HTTPS":true},"8081":{"HTTPS":true}},"Web":{"'$H':8443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:8123"}}},"'$H':8081":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:3001"}}}},"AllowFunnel":{"'$H':8443":true}'

printf '{%s}' "$existing" > "$TS_SERVE_JSON"; : > "$TS_LOG"
out="$(funnel enable)"
expect_has "enable on a free 443 runs funnel --bg --https=443 to the proxy" "tailscale funnel --bg --https=443 http://127.0.0.1:28080" "$(cat "$TS_LOG")"
expect_has "enable prints status before and after" "(stub funnel status)" "$out"
grep -q reset "$TS_LOG" && t_fail "never runs reset" || t_ok "never runs reset"

printf '{"TCP":{"443":{"HTTPS":true}},"Web":{"%s:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:28080"}}}}}' "$H" > "$TS_SERVE_JSON"; : > "$TS_LOG"
out="$(funnel enable)"
expect_has "enable when already ours is a no-op" "Already enabled" "$out"
grep -q -- '--bg' "$TS_LOG" && t_fail "no second funnel command" || t_ok "no second funnel command"

printf '{"TCP":{"443":{"HTTPS":true}},"Web":{"%s:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:9999"}}}}}' "$H" > "$TS_SERVE_JSON"; : > "$TS_LOG"
out="$(funnel enable)"; rc=$?
expect_eq "enable refuses when 443 serves something else (exit 1)" 1 "$rc"
expect_has "refusal explains it" "Not overwriting" "$out"
grep -qE -- '--bg|off|reset' "$TS_LOG" && t_fail "nothing changed on refusal" "$(cat "$TS_LOG")" || t_ok "nothing changed on refusal"

out="$(funnel disable)"; rc=$?
expect_eq "disable refuses to touch a foreign 443" 1 "$rc"

printf '{"TCP":{"443":{"HTTPS":true}},"Web":{"%s:443":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:28080"}}}}}' "$H" > "$TS_SERVE_JSON"; : > "$TS_LOG"
funnel disable >/dev/null
expect_has "disable turns off only 443" "tailscale funnel --https=443 off" "$(cat "$TS_LOG")"

: > "$TS_LOG"
out="$(TS_NAME=other-box.tail1.ts.net funnel enable)"; rc=$?
expect_eq "enable refuses when PUBLIC_HOST is not this machine" 1 "$rc"
expect_has "and says why" "PUBLIC_HOST in .env" "$out"

printf '{}' > "$TS_SERVE_JSON"; : > "$TS_LOG"
funnel enable --dry-run >/dev/null
grep -q -- '--bg' "$TS_LOG" && t_fail "--dry-run runs nothing" || t_ok "--dry-run runs nothing"

# --- keycloak-apply.sh / add-user.sh refuse bad input before contacting Keycloak ------------
base_env
"$SCRIPTS/gen-secrets.sh" >/dev/null 2>&1
out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x SMTP_SECURE=none \
  "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
expect_eq "keycloak-apply.sh: plain SMTP refused (production realm needs TLS)" 1 "$rc"
expect_has "  and says why" "starttls or tls" "$out"
out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x SMTP_PORT=abc \
  "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
expect_eq "keycloak-apply.sh: non-numeric SMTP_PORT refused" 1 "$rc"
out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com REGISTRATION_ENABLED=yes \
  "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
expect_eq "keycloak-apply.sh: REGISTRATION_ENABLED must be true/false" 1 "$rc"
expect_has "  and says why" "REGISTRATION_ENABLED must be true or false" "$out"
out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com RECAPTCHA_SITE_KEY=abc \
  "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
expect_eq "keycloak-apply.sh: half a reCAPTCHA key pair refused" 1 "$rc"
expect_has "  and says why" "RECAPTCHA_SITE_KEY and RECAPTCHA_SECRET_KEY" "$out"
for bad_origin in https://localhost:5173 http://localhost:5173 https://127.0.0.1 http://manudubo.github.io; do
  out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com FRONTEND_ORIGIN=$bad_origin \
    "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
  expect_eq "keycloak-apply.sh: FRONTEND_ORIGIN=$bad_origin refused" 1 "$rc"
  expect_has "  and says why" "Back to application" "$out"
done
grep -q 'printf .  "registration_allowed": %s' "$SCRIPTS/keycloak-apply.sh" \
  && grep -q -- '-e TF_VAR_recaptcha_secret_key' "$SCRIPTS/keycloak-apply.sh" \
  && ! grep -q 'recaptcha_secret_key"' "$SCRIPTS/keycloak-apply.sh" \
  && t_ok "keycloak-apply.sh: sign-up flag in the tfvars file, captcha secret only in the environment" \
  || t_fail "keycloak-apply.sh: sign-up flag in the tfvars file, captcha secret only in the environment"
for bad in yes 1 TRUE; do
  out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com REMEMBER_ME=$bad \
    "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
  expect_eq "keycloak-apply.sh: REMEMBER_ME=$bad refused" 1 "$rc"
  expect_has "  and says why" "REMEMBER_ME must be true or false" "$out"
done
for bad in 30d 0m -5m 1.5h abc 1234567s; do
  out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com SSO_SESSION_MAX_REMEMBER_ME=$bad \
    "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
  expect_eq "keycloak-apply.sh: session length '$bad' refused" 1 "$rc"
  expect_has "  and says why" "SSO_SESSION_MAX_REMEMBER_ME must look like" "$out"
done
out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com REMEMBER_ME=true \
  SSO_SESSION_IDLE_REMEMBER_ME=720h "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
expect_eq "keycloak-apply.sh: REMEMBER_ME=true without both lifetimes refused" 1 "$rc"
expect_has "  and says why" "REMEMBER_ME=true needs SSO_SESSION_IDLE_REMEMBER_ME and SSO_SESSION_MAX_REMEMBER_ME" "$out"
for bad in yes 1 TRUE; do
  out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com REVOKE_REFRESH_TOKEN=$bad \
    "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
  expect_eq "keycloak-apply.sh: REVOKE_REFRESH_TOKEN=$bad refused" 1 "$rc"
  expect_has "  and says why" "REVOKE_REFRESH_TOKEN must be true or false" "$out"
done
for bad in 4 -1 1.5 x 10; do
  out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com REVOKE_REFRESH_TOKEN=true REFRESH_TOKEN_MAX_REUSE=$bad \
    "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
  expect_eq "keycloak-apply.sh: REFRESH_TOKEN_MAX_REUSE=$bad refused" 1 "$rc"
  expect_has "  and says why" "REFRESH_TOKEN_MAX_REUSE must be a whole number from 0 to 3" "$out"
done
out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com REVOKE_REFRESH_TOKEN=false REFRESH_TOKEN_MAX_REUSE=2 \
  "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
expect_eq "keycloak-apply.sh: REFRESH_TOKEN_MAX_REUSE without rotation refused" 1 "$rc"
expect_has "  and says why" "REFRESH_TOKEN_MAX_REUSE has no effect unless REVOKE_REFRESH_TOKEN=true" "$out"
out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com WEBAUTHN_DISCOVERABLE_CREDENTIAL=yes \
  "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
expect_eq "keycloak-apply.sh: WEBAUTHN_DISCOVERABLE_CREDENTIAL=yes refused" 1 "$rc"
expect_has "  and says why" "WEBAUTHN_DISCOVERABLE_CREDENTIAL must be true or false" "$out"

# --- keycloak-apply.sh against stub curl/terraform: tfvars content and the destroy guard ----
cat > "$WORK/bin/terraform" <<'EOF'
#!/usr/bin/env bash
# Which secrets reached terraform's ENVIRONMENT (never the values), for the owner-admin / reCAPTCHA tests.
echo "terraform $* [owner_pw=${TF_VAR_owner_admin_password:+set} recaptcha_secret=${TF_VAR_recaptcha_secret_key:+set}]" >> "$TF_LOG"
case "$1" in
  init) exit 0 ;;
  state) echo keycloak_realm.japan_trip ;;
  plan) echo "  # keycloak_realm.japan_trip will be updated in-place" > plan-stub.txt; echo "Plan: 5 to add, 1 to change, 0 to destroy."; exit "${TF_PLAN_RC:-2}" ;;
  show) cat "$TF_SHOW_JSON" ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$WORK/bin/terraform"
export TF_LOG="$WORK/tf.log" TF_SHOW_JSON="$WORK/plan.json" SELFHOST_STATE_DIR="$WORK/state"
apply_stubbed() { # KEY=VAL... -> output of keycloak-apply.sh --dry-run; sets rc
  out="$(env PATH="$WORK/bin:$PATH" SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com "$@" \
    "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
}
plan_json() { # actions-json-per-resource ...: address=action[,action]
  python3 - "$@" <<'PY' > "$TF_SHOW_JSON"
import json, sys
rcs = []
for a in sys.argv[1:]:
    addr, acts = a.split("=")
    rcs.append({"address": addr, "change": {"actions": acts.split(",")}})
print(json.dumps({"resource_changes": rcs}))
PY
}
tfvars="$WORK/state/terraform/keycloak/production.auto.tfvars.json"

plan_json keycloak_realm.japan_trip=update keycloak_authentication_flow.passkey=create keycloak_openid_user_property_protocol_mapper.email_claim=no-op
apply_stubbed
expect_eq "destroy guard: create/update/no-op plan passes" 0 "$rc"
expect_has "  and is only a dry run" "Dry run" "$out"
expect_eq "tfvars: remember_me defaults to false" false "$(python3 -c 'import json,sys; print(str(json.load(open(sys.argv[1]))["remember_me"]).lower())' "$tfvars")"
expect_eq "tfvars: no session lifetimes unless set in .env" 0 "$(grep -c sso_session "$tfvars")"
expect_eq "tfvars: app_origins and base path come from config/deploy-defaults.json" \
  "https://manudubo.github.io /tplan/" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["app_origins"][0], d["app_base_path"])' "$tfvars")"

apply_stubbed REMEMBER_ME=true SSO_SESSION_IDLE_REMEMBER_ME=720h SSO_SESSION_MAX_REMEMBER_ME=2160h SSO_SESSION_IDLE_TIMEOUT=1h
expect_eq "REMEMBER_ME opt-in plans" 0 "$rc"
expect_eq "tfvars: opt-in values reach Terraform" \
  "True 720h 2160h 1h" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["remember_me"], d["sso_session_idle_timeout_remember_me"], d["sso_session_max_lifespan_remember_me"], d["sso_session_idle_timeout"])' "$tfvars")"

expect_eq "tfvars: refresh-token rotation defaults to on, reuse left to the Terraform default (1)" "True 0" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["revoke_refresh_token"], "refresh_token_max_reuse" in d and 1 or 0)' "$tfvars")"
expect_eq "tfvars: discoverable_credential stays off by default (owner opts in after the upgrade)" false \
  "$(python3 -c 'import json,sys; print(str(json.load(open(sys.argv[1]))["webauthn_discoverable_credential"]).lower())' "$tfvars")"
apply_stubbed WEBAUTHN_DISCOVERABLE_CREDENTIAL=true
expect_eq "WEBAUTHN_DISCOVERABLE_CREDENTIAL=true plans" 0 "$rc"
expect_eq "tfvars: discoverable_credential opt-in reaches Terraform" True \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["webauthn_discoverable_credential"])' "$tfvars")"

expect_eq "tfvars: master passkeys stay off by default (master realm untouched)" false \
  "$(python3 -c 'import json,sys; print(str(json.load(open(sys.argv[1]))["master_passkeys_enabled"]).lower())' "$tfvars")"
apply_stubbed MASTER_PASSKEYS_ENABLED=true
expect_eq "MASTER_PASSKEYS_ENABLED=true plans" 0 "$rc"
expect_eq "tfvars: master passkeys opt-in reaches Terraform" True \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["master_passkeys_enabled"])' "$tfvars")"
out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com MASTER_PASSKEYS_ENABLED=yes \
  "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
expect_eq "keycloak-apply.sh: MASTER_PASSKEYS_ENABLED=yes refused" 1 "$rc"
expect_has "  and says why" "MASTER_PASSKEYS_ENABLED must be true or false" "$out"

# MASTER-MFA-01 (A3): second factor for the admin console, cloned flow plus one pointer, both off by default.
apply_stubbed
expect_eq "tfvars: the master MFA flow is off and the pointer stays on v1 by default" "False v1" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["master_mfa_flow_enabled"], d["master_browser_flow_version"])' "$tfvars")"
apply_stubbed MASTER_PASSKEYS_ENABLED=true MASTER_MFA_FLOW_ENABLED=true
expect_eq "MASTER_MFA_FLOW_ENABLED=true plans (clone created, pointer unchanged)" 0 "$rc"
expect_eq "  tfvars: clone on, pointer v1" "True v1" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["master_mfa_flow_enabled"], d["master_browser_flow_version"])' "$tfvars")"
apply_stubbed MASTER_PASSKEYS_ENABLED=true MASTER_MFA_FLOW_ENABLED=true MASTER_BROWSER_FLOW_VERSION=v2
expect_eq "MASTER_BROWSER_FLOW_VERSION=v2 with the clone plans" 0 "$rc"
expect_eq "  tfvars: pointer v2" v2 \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["master_browser_flow_version"])' "$tfvars")"
apply_stubbed MASTER_MFA_FLOW_ENABLED=true
expect_eq "keycloak-apply.sh: the MFA flow without MASTER_PASSKEYS_ENABLED is refused" 1 "$rc"
expect_has "  and says why" "MASTER_MFA_FLOW_ENABLED=true needs MASTER_PASSKEYS_ENABLED=true" "$out"
apply_stubbed MASTER_PASSKEYS_ENABLED=true MASTER_BROWSER_FLOW_VERSION=v2
expect_eq "keycloak-apply.sh: pointer v2 without the clone is refused" 1 "$rc"
expect_has "  and says to create the clone first" "MASTER_BROWSER_FLOW_VERSION=v2 needs MASTER_MFA_FLOW_ENABLED=true" "$out"
apply_stubbed MASTER_PASSKEYS_ENABLED=true MASTER_MFA_FLOW_ENABLED=yes
expect_eq "keycloak-apply.sh: MASTER_MFA_FLOW_ENABLED=yes refused" 1 "$rc"
apply_stubbed MASTER_PASSKEYS_ENABLED=true MASTER_MFA_FLOW_ENABLED=true MASTER_BROWSER_FLOW_VERSION=v3
expect_eq "keycloak-apply.sh: MASTER_BROWSER_FLOW_VERSION=v3 refused" 1 "$rc"
envex_mfa="$(cat "$HERE/../.env.example")"
expect_eq ".env.example: MASTER_MFA_FLOW_ENABLED=false and MASTER_BROWSER_FLOW_VERSION=v1 are written out" 2 \
  "$(grep -cE '^(MASTER_MFA_FLOW_ENABLED=false|MASTER_BROWSER_FLOW_VERSION=v1)$' <<<"$envex_mfa")"
mfa_tf="$(cat "$HERE/../../../terraform/keycloak/master-mfa.tf")"
expect_has "master-mfa.tf: the clone is named -v2 (practice: clone, edit, repoint)" 'alias       = "master-browser-passkey-v2"' "$mfa_tf"
expect_has "master-mfa.tf: the OTP form is REQUIRED" 'authenticator     = "auth-otp-form"' "$mfa_tf"
case "$mfa_tf" in *'alias       = "master-browser-passkey"'*) t_fail "master-mfa.tf: the v1 flow is not redefined there" ;; *) t_ok "master-mfa.tf: the v1 flow is not redefined there" ;; esac
expect_has "master-passkeys.tf: the binding reads the one pointer" "browser_flow = local.master_active_browser_flow" \
  "$(cat "$HERE/../../../terraform/keycloak/master-passkeys.tf")"

# Roadmap 03: LoA step-up flow for the japan-trip realm, cloned flow plus one pointer, both off by default.
apply_stubbed
expect_eq "tfvars: the step-up flow is off and the browser pointer stays on v1 by default" "False v1" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["stepup_flow_enabled"], d["browser_flow_version"])' "$tfvars")"
apply_stubbed STEPUP_FLOW_ENABLED=true
expect_eq "STEPUP_FLOW_ENABLED=true plans (clone created, pointer unchanged)" 0 "$rc"
expect_eq "  tfvars: clone on, pointer v1" "True v1" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["stepup_flow_enabled"], d["browser_flow_version"])' "$tfvars")"
apply_stubbed STEPUP_FLOW_ENABLED=true BROWSER_FLOW_VERSION=v2
expect_eq "BROWSER_FLOW_VERSION=v2 with the clone plans" 0 "$rc"
expect_eq "  tfvars: browser pointer v2" v2 \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["browser_flow_version"])' "$tfvars")"
apply_stubbed BROWSER_FLOW_VERSION=v2
expect_eq "keycloak-apply.sh: browser pointer v2 without the clone is refused" 1 "$rc"
expect_has "  and says to create the clone first" "BROWSER_FLOW_VERSION=v2 needs STEPUP_FLOW_ENABLED=true" "$out"
apply_stubbed STEPUP_FLOW_ENABLED=yes
expect_eq "keycloak-apply.sh: STEPUP_FLOW_ENABLED=yes refused" 1 "$rc"
apply_stubbed STEPUP_FLOW_ENABLED=true BROWSER_FLOW_VERSION=v3
expect_eq "keycloak-apply.sh: BROWSER_FLOW_VERSION=v3 refused" 1 "$rc"
expect_eq ".env.example: STEPUP_FLOW_ENABLED=false and BROWSER_FLOW_VERSION=v1 are written out" 2 \
  "$(grep -cE '^(STEPUP_FLOW_ENABLED=false|BROWSER_FLOW_VERSION=v1)$' "$HERE/../.env.example")"
stepup_tf="$(cat "$HERE/../../../terraform/keycloak/stepup-flow.tf")"
expect_has "stepup-flow.tf: the clone is named -v2 (practice: clone, edit, repoint)" 'alias       = "browser-passkey-v2"' "$stepup_tf"
case "$stepup_tf" in *'alias       = "browser-passkey"'*) t_fail "stepup-flow.tf: the v1 flow is not redefined there" ;; *) t_ok "stepup-flow.tf: the v1 flow is not redefined there" ;; esac
expect_has "flows.tf: the binding reads the one pointer" "browser_flow      = local.active_browser_flow" \
  "$(cat "$HERE/../../../terraform/keycloak/flows.tf")"
expect_has "master-passkeys.tf: v1 keeps its alias" 'alias       = "master-browser-passkey"' \
  "$(cat "$HERE/../../../terraform/keycloak/master-passkeys.tf")"

expect_eq "tfvars: Keycloak's delete_credential action is switched off by default (the backend deletes passkeys)" false \
  "$(python3 -c 'import json,sys; print(str(json.load(open(sys.argv[1]))["delete_credential_action_enabled"]).lower())' "$tfvars")"
apply_stubbed DELETE_CREDENTIAL_ACTION_ENABLED=true
expect_eq "DELETE_CREDENTIAL_ACTION_ENABLED=true plans" 0 "$rc"
expect_eq "tfvars: turning delete_credential back on (the rollback) reaches Terraform" True \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["delete_credential_action_enabled"])' "$tfvars")"
out="$(SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x EMAIL_FROM=u@gmail.com DELETE_CREDENTIAL_ACTION_ENABLED=maybe \
  "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
expect_eq "keycloak-apply.sh: DELETE_CREDENTIAL_ACTION_ENABLED=maybe refused" 1 "$rc"
expect_has "  and says why" "DELETE_CREDENTIAL_ACTION_ENABLED must be true or false" "$out"

apply_stubbed REVOKE_REFRESH_TOKEN=false
expect_eq "REVOKE_REFRESH_TOKEN=false plans" 0 "$rc"
expect_eq "tfvars: rotation can be switched off, reuse not set" "False 0" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["revoke_refresh_token"], "refresh_token_max_reuse" in d and 1 or 0)' "$tfvars")"
apply_stubbed REVOKE_REFRESH_TOKEN=true
expect_eq "REVOKE_REFRESH_TOKEN=true plans" 0 "$rc"
expect_eq "tfvars: rotation on, reuse left to the Terraform default" "True 0" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["revoke_refresh_token"], "refresh_token_max_reuse" in d and 1 or 0)' "$tfvars")"
apply_stubbed REFRESH_TOKEN_MAX_REUSE=2
expect_eq "REFRESH_TOKEN_MAX_REUSE alone plans now that rotation is the default" 0 "$rc"
expect_eq "tfvars: default rotation with the chosen reuse" "True 2" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["revoke_refresh_token"], d["refresh_token_max_reuse"])' "$tfvars")"
apply_stubbed REVOKE_REFRESH_TOKEN=true REFRESH_TOKEN_MAX_REUSE=0
expect_eq "REFRESH_TOKEN_MAX_REUSE=0 plans" 0 "$rc"
expect_eq "tfvars: strict single use reaches Terraform" "True 0" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["revoke_refresh_token"], d["refresh_token_max_reuse"])' "$tfvars")"

# Terraform refuses a variable set twice in one tfvars file ("Duplicate attribute definition"), but
# json.load does not: parse the generated file strictly, once with every optional key present.
apply_stubbed REVOKE_REFRESH_TOKEN=true REFRESH_TOKEN_MAX_REUSE=1 PASSWORD_CHANGE_MAX_AUTH_AGE=120 SSO_SESSION_IDLE_TIMEOUT=30m
expect_eq "tfvars: no key is written twice (Terraform rejects duplicates)" "ok" \
  "$(python3 -c '
import json,sys
def no_dups(pairs):
    keys=[k for k,_ in pairs]
    dup=sorted({k for k in keys if keys.count(k)>1})
    if dup: print("duplicate keys: "+", ".join(dup)); sys.exit(0)
    return dict(pairs)
json.load(open(sys.argv[1]), object_pairs_hook=no_dups); print("ok")' "$tfvars")"

# KC-EVENTS-01: Keycloak's own security notices are on by default for self-hosting and can be turned off.
expect_eq "tfvars: security notices default to on" True \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["security_notice_emails"])' "$tfvars")"
apply_stubbed SECURITY_NOTICE_EMAILS=false
expect_eq "SECURITY_NOTICE_EMAILS=false plans" 0 "$rc"
expect_eq "tfvars: SECURITY_NOTICE_EMAILS=false reaches Terraform" False \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["security_notice_emails"])' "$tfvars")"
apply_stubbed SECURITY_NOTICE_EMAILS=true
expect_eq "tfvars: SECURITY_NOTICE_EMAILS=true reaches Terraform" True \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["security_notice_emails"])' "$tfvars")"
for bad in yes 1 TRUE; do
  apply_stubbed SECURITY_NOTICE_EMAILS=$bad
  expect_eq "keycloak-apply.sh: SECURITY_NOTICE_EMAILS=$bad refused" 1 "$rc"
  expect_has "  and says why" "SECURITY_NOTICE_EMAILS must be true or false" "$out"
done
# The listener is only safe with the server option that limits it to credential changes (otherwise
# it also mails every failed sign-in and sends two mails per password change): the compose file
# must set it, to exactly those two events.
events="$(sed -n 's/^ *KC_SPI_EVENTS_LISTENER__EMAIL__INCLUDE_EVENTS: *//p' "$HERE/../docker-compose.prod.yml")"
expect_eq "docker-compose.prod.yml: the e-mail listener is limited to credential changes" "UPDATE_CREDENTIAL,REMOVE_CREDENTIAL" "$events"
grep -q '^SECURITY_NOTICE_EMAILS=true' "$HERE/../.env.example" \
  && t_ok ".env.example documents SECURITY_NOTICE_EMAILS (default true)" || t_fail ".env.example documents SECURITY_NOTICE_EMAILS (default true)"

# --- OWNER-ADMIN-01: the owner's master-realm console account ------------------------------------
owner_pw='correct-horse-battery-staple'
apply_stubbed
expect_eq "owner admin: none unless OWNER_ADMIN_* is set (no key in tfvars, nothing in the environment)" "0 0" \
  "$(grep -c owner_admin "$tfvars") $(grep -c 'owner_pw=set' "$TF_LOG")"
: > "$TF_LOG"
apply_stubbed OWNER_ADMIN_USERNAME=legion-owner OWNER_ADMIN_PASSWORD="$owner_pw"
expect_eq "owner admin: a valid pair plans" 0 "$rc"
expect_eq "  the username reaches Terraform through the tfvars file" legion-owner \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["owner_admin_username"])' "$tfvars")"
expect_eq "  the password reaches terraform only as TF_VAR_owner_admin_password" yes "$(grep -q 'owner_pw=set' "$TF_LOG" && echo yes || echo no)"
leaks="$(grep -rl -- "$owner_pw" "$WORK/state" "$TF_LOG" 2>/dev/null | tr '\n' ' ')"
expect_eq "  the password is in no file Terraform reads, no plan, no log" "" "$leaks"
case "$out" in *"$owner_pw"*) t_fail "  the password is never printed" ;; *) t_ok "  the password is never printed" ;; esac
expect_has "  the console account is announced (without the password)" "legion-owner" "$out"
apply_stubbed OWNER_ADMIN_USERNAME=legion-owner OWNER_ADMIN_PASSWORD="$owner_pw" OWNER_ADMIN_EMAIL=me@example.com
expect_eq "  the optional e-mail reaches the tfvars file" me@example.com \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["owner_admin_email"])' "$tfvars")"
: > "$TF_LOG"
apply_stubbed TF_VAR_owner_admin_password=stray-value-from-the-callers-shell
expect_eq "  a stray TF_VAR_owner_admin_password never creates an account" "0" "$(grep -c 'owner_pw=set' "$TF_LOG")"

apply_stubbed OWNER_ADMIN_USERNAME=legion-owner
expect_eq "owner admin: a username without a password is refused" 1 "$rc"
expect_has "  and says both are needed" "Set both OWNER_ADMIN_USERNAME and OWNER_ADMIN_PASSWORD" "$out"
apply_stubbed OWNER_ADMIN_PASSWORD="$owner_pw"
expect_eq "owner admin: a password without a username is refused" 1 "$rc"
expect_has "  and says both are needed" "Set both OWNER_ADMIN_USERNAME and OWNER_ADMIN_PASSWORD" "$out"
apply_stubbed OWNER_ADMIN_USERNAME=legion-owner OWNER_ADMIN_PASSWORD=short-pass-13
expect_eq "owner admin: a password under 14 characters is refused" 1 "$rc"
expect_has "  and says why" "at least 14 characters" "$out"
case "$out" in *short-pass-13*) t_fail "  the refused password is not echoed" ;; *) t_ok "  the refused password is not echoed" ;; esac
apply_stubbed OWNER_ADMIN_USERNAME=admin OWNER_ADMIN_PASSWORD="$owner_pw"
expect_eq "owner admin: the username 'admin' (the bootstrap account) is refused" 1 "$rc"
expect_has "  and says why" "must not be 'admin'" "$out"
for bad_user in 'Owner' 'ab' 'two words' '-owner' 'o@x.com' 'own;er'; do
  apply_stubbed OWNER_ADMIN_USERNAME="$bad_user" OWNER_ADMIN_PASSWORD="$owner_pw"
  expect_eq "owner admin: username '$bad_user' refused" 1 "$rc"
done
apply_stubbed OWNER_ADMIN_USERNAME=legion-owner OWNER_ADMIN_PASSWORD="xx-Legion-Owner-xx"
expect_eq "owner admin: a password containing the username is refused" 1 "$rc"
kc_pw="$(sed -n 's/^KC_ADMIN_PASSWORD=//p' "$WORK/.env")"
apply_stubbed OWNER_ADMIN_USERNAME=legion-owner OWNER_ADMIN_PASSWORD="$kc_pw"
expect_eq "owner admin: the bootstrap admin's password is refused" 1 "$rc"
apply_stubbed OWNER_ADMIN_USERNAME=legion-owner OWNER_ADMIN_PASSWORD="$owner_pw" OWNER_ADMIN_EMAIL='not an email'
expect_eq "owner admin: a malformed e-mail is refused" 1 "$rc"
apply_stubbed OWNER_ADMIN_EMAIL=me@example.com
expect_eq "owner admin: an e-mail alone is refused" 1 "$rc"

# The state holds the owner's initial password (and the other managed secrets): the scripts make it owner-only.
mkdir -p "$WORK/state/terraform/keycloak/.terraform"
chmod 755 "$WORK/state" "$WORK/state/terraform" "$WORK/state/terraform/keycloak"
printf '{}' > "$WORK/state/terraform/keycloak/terraform.tfstate"; chmod 644 "$WORK/state/terraform/keycloak/terraform.tfstate"
printf '{}' > "$WORK/state/terraform/keycloak/terraform.tfstate.backup"; chmod 644 "$WORK/state/terraform/keycloak/terraform.tfstate.backup"
apply_stubbed OWNER_ADMIN_USERNAME=legion-owner OWNER_ADMIN_PASSWORD="$owner_pw"
expect_eq "state: directories are 700 and state files 600 after a run" "700 700 700 600 600 600" \
  "$(stat -c '%a' "$WORK/state" "$WORK/state/terraform" "$WORK/state/terraform/keycloak" \
       "$WORK/state/terraform/keycloak/terraform.tfstate" "$WORK/state/terraform/keycloak/terraform.tfstate.backup" \
       "$tfvars" | tr '\n' ' ' | sed 's/ $//')"
grep -q -- '-e TF_VAR_owner_admin_password' "$SCRIPTS/keycloak-apply.sh" \
  && ! grep -q 'owner_admin_password"' "$SCRIPTS/keycloak-apply.sh" \
  && t_ok "keycloak-apply.sh: the owner password is passed to the Terraform image by environment only" \
  || t_fail "keycloak-apply.sh: the owner password is passed to the Terraform image by environment only"
for v in OWNER_ADMIN_USERNAME OWNER_ADMIN_PASSWORD OWNER_ADMIN_EMAIL; do
  grep -q "^$v=\$" "$HERE/../.env.example" \
    && t_ok ".env.example: $v is documented and empty by default" || t_fail ".env.example: $v is documented and empty by default"
done
# The console must stay private: published on loopback only, and never proxied by Caddy.
# shellcheck disable=SC2016  # the literal ${KC_ADMIN_PORT...} is the compose text
grep -q '"127.0.0.1:${KC_ADMIN_PORT:-28081}:8080"' "$HERE/../docker-compose.prod.yml" \
  && t_ok "docker-compose.prod.yml: the admin console port is published on 127.0.0.1 only" \
  || t_fail "docker-compose.prod.yml: the admin console port is published on 127.0.0.1 only"
grep -q '@kc_admin path /auth/admin /auth/admin/\* /auth/realms/master /auth/realms/master/\*' "$HERE/../caddy/snippets.caddy" \
  && t_ok "snippets.caddy: /auth/admin and the master realm are matched and never proxied" \
  || t_fail "snippets.caddy: /auth/admin and the master realm are matched and never proxied"
# A3: the tailnet-only admin listener is published on loopback only.
# shellcheck disable=SC2016  # the literal ${KC_ADMIN_PROXY_PORT...} is the compose text
grep -q '"127.0.0.1:${KC_ADMIN_PROXY_PORT:-28082}:8081"' "$HERE/../docker-compose.prod.yml" \
  && t_ok "docker-compose.prod.yml: the tailnet admin listener is published on 127.0.0.1 only" \
  || t_fail "docker-compose.prod.yml: the tailnet admin listener is published on 127.0.0.1 only"

# --- Open sign-up WITHOUT reCAPTCHA is a supported setup -----------------------------------------
: > "$TF_LOG"
apply_stubbed REGISTRATION_ENABLED=true
expect_eq "sign-up without reCAPTCHA: REGISTRATION_ENABLED=true plans with no RECAPTCHA_* set" 0 "$rc"
expect_eq "  registration_allowed is true, the site key empty" "True ''" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["registration_allowed"], repr(d["recaptcha_site_key"]))' "$tfvars")"
expect_eq "  no captcha secret reaches terraform" "0" "$(grep -c 'recaptcha_secret=set' "$TF_LOG")"
expect_eq "  nothing in the script makes captcha mandatory (no require_recaptcha)" "0" "$(grep -c require_recaptcha "$SCRIPTS/keycloak-apply.sh")"
: > "$TF_LOG"
apply_stubbed REGISTRATION_ENABLED=true RECAPTCHA_SITE_KEY=sitekey RECAPTCHA_SECRET_KEY=secretkey
expect_eq "sign-up with reCAPTCHA (optional): both keys plan; the secret travels by environment only" "0 yes" \
  "$rc $(grep -q 'recaptcha_secret=set' "$TF_LOG" && echo yes || echo no)"
expect_eq "  the secret is in no file" "" "$(grep -rl secretkey "$WORK/state" 2>/dev/null | tr '\n' ' ')"

plan_json keycloak_realm.japan_trip=update keycloak_openid_user_property_protocol_mapper.profile_username=delete,create keycloak_generic_role_mapper.recovery_scope_manage_users[0]=delete
apply_stubbed
expect_eq "destroy guard: replacing a protocol mapper stops the run" 1 "$rc"
expect_has "  names the replaced mapper" "replace  keycloak_openid_user_property_protocol_mapper.profile_username" "$out"
expect_has "  names the destroyed role mapping" "destroy  keycloak_generic_role_mapper.recovery_scope_manage_users[0]" "$out"
expect_has "  points to ALLOW_DESTROY" "ALLOW_DESTROY=1" "$out"
case "$out" in *"Dry run"*) t_fail "  and applies nothing" "$out" ;; *) t_ok "  and applies nothing" ;; esac
apply_stubbed ALLOW_DESTROY=1
expect_eq "destroy guard: ALLOW_DESTROY=1 continues (and still warns)" 0 "$rc"
expect_has "  warns" "ALLOW_DESTROY=1: continuing" "$out"
printf 'not json' > "$TF_SHOW_JSON"
apply_stubbed
expect_eq "destroy guard: unreadable plan fails closed" 1 "$rc"
expect_has "  says so" "could not read the plan" "$out"
[ -e "$WORK/state/terraform/keycloak/selfhost.tfplan" ] && t_fail "refused plan file is removed" || t_ok "refused plan file is removed"

# --- MAIL-01: one sender for Keycloak and the backend --------------------------------------------
# resolve_mail_sender in a subshell: prints "<address>|<name>|<EMAIL_FROM>" or the error (rc in $rc).
sender() { # KEY=VAL...
  out="$( (
    for kv in "$@"; do export "${kv?}"; done
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"
    resolve_mail_sender
    printf '%s|%s|%s|%s|%s' "${MAIL_FROM_ADDRESS:-}" "${MAIL_FROM_DISPLAY_NAME:-}" "${EMAIL_FROM:-}" "${MAIL_FROM:-}" "${SMTP_FROM:-}"
  ) 2>&1 )"; rc=$?
}
sender; expect_eq "sender: nothing set = nothing exported (callers report it)" "||||" "$out"
sender MAIL_FROM=me@gmail.com
expect_eq "sender: MAIL_FROM alone, default display name" "me@gmail.com|TPlan|TPlan <me@gmail.com>|me@gmail.com|TPlan <me@gmail.com>" "$out"
sender MAIL_FROM=me@gmail.com "MAIL_FROM_NAME=Japan Trip"
expect_eq "sender: MAIL_FROM + MAIL_FROM_NAME" "me@gmail.com|Japan Trip|Japan Trip <me@gmail.com>|me@gmail.com|Japan Trip <me@gmail.com>" "$out"
sender "EMAIL_FROM=Trip <me@gmail.com>"
expect_eq "sender: old EMAIL_FROM alias keeps working (name and address split)" "me@gmail.com|Trip|Trip <me@gmail.com>|me@gmail.com|Trip <me@gmail.com>" "$out"
sender SMTP_FROM=me@gmail.com
expect_eq "sender: old SMTP_FROM alias keeps working" "me@gmail.com|TPlan|TPlan <me@gmail.com>|me@gmail.com|TPlan <me@gmail.com>" "$out"
sender MAIL_FROM=Me@Gmail.com "EMAIL_FROM=Trip <me@gmail.com>" SMTP_FROM=me@gmail.com MAIL_FROM_NAME=Trip
expect_eq "sender: values that agree are accepted (address case-insensitive)" 0 "$rc"
sender MAIL_FROM=a@gmail.com EMAIL_FROM=b@gmail.com
expect_eq "sender: different addresses are refused" 1 "$rc"
expect_has "  and the message names both settings" "MAIL_FROM and EMAIL_FROM name different sender addresses" "$out"
sender EMAIL_FROM=a@gmail.com SMTP_FROM=b@gmail.com
expect_has "sender: the two aliases must agree too" "EMAIL_FROM and SMTP_FROM name different sender addresses" "$out"
sender "EMAIL_FROM=A <a@gmail.com>" MAIL_FROM_NAME=B
expect_has "sender: different display names are refused" "EMAIL_FROM and MAIL_FROM_NAME disagree on the sender display name" "$out"
sender MAIL_FROM_NAME=B
expect_has "sender: a name without an address is refused" "MAIL_FROM_NAME is set but MAIL_FROM" "$out"
sender "MAIL_FROM=not an address"
expect_has "sender: an invalid address is refused" "MAIL_FROM is not a valid address" "$out"
sender MAIL_FROM=a@gmail.com 'MAIL_FROM_NAME=x <y>'
expect_has "sender: angle brackets in the name are refused" "MAIL_FROM_NAME must not contain" "$out"

# keycloak-apply.sh: the realm gets the same pair the backend gets.
base_env
sed -i '/^EMAIL_FROM=/d' "$WORK/.env"
"$SCRIPTS/gen-secrets.sh" >/dev/null 2>&1
plan_json keycloak_realm.japan_trip=update
apply_mail() { # KEY=VAL... -> output of keycloak-apply.sh --dry-run; sets rc (no sender preset)
  out="$(env PATH="$WORK/bin:$PATH" SMTP_HOST=smtp.gmail.com SMTP_USER=u@gmail.com SMTP_PASS=x "$@" \
    "$SCRIPTS/keycloak-apply.sh" --dry-run 2>&1)"; rc=$?
}
smtp_vars() { python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["smtp_from"], "/", d["smtp_from_display_name"])' "$tfvars"; }
apply_mail MAIL_FROM=owner@gmail.com "MAIL_FROM_NAME=Japan Trip"
expect_eq "keycloak-apply.sh: MAIL_FROM + MAIL_FROM_NAME reach the realm smtp_server" 0 "$rc"
expect_eq "  tfvars smtp_from / display name" "owner@gmail.com / Japan Trip" "$(smtp_vars)"
apply_mail "EMAIL_FROM=Old Name <owner@gmail.com>"
expect_eq "keycloak-apply.sh: the old EMAIL_FROM alone still works" "owner@gmail.com / Old Name" "$(smtp_vars)"
apply_mail MAIL_FROM=owner@gmail.com
expect_eq "keycloak-apply.sh: no name configured = TPlan, same as the backend" "owner@gmail.com / TPlan" "$(smtp_vars)"
apply_mail MAIL_FROM=owner@gmail.com EMAIL_FROM=other@gmail.com
expect_eq "keycloak-apply.sh: disagreeing sender settings stop before Terraform" 1 "$rc"
expect_has "  and say which settings" "MAIL_FROM and EMAIL_FROM name different sender addresses" "$out"
apply_mail EMAIL_FROM= MAIL_FROM=
expect_eq "keycloak-apply.sh: no sender at all is refused" 1 "$rc"
expect_has "  and asks for MAIL_FROM" "Set MAIL_FROM" "$out"

# mail-test.sh against a stub docker: nothing is sent unless asked, secrets never printed.
cat > "$WORK/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> "$DOCKER_LOG"
[ "${DOCKER_STUB_RC:-0}" = 0 ] || { echo "FAILED to send: auth: auth rejected: 535 5.7.8 Username and Password not accepted" >&2; exit "$DOCKER_STUB_RC"; }
echo "accepted by the mail server"
EOF
chmod +x "$WORK/bin/docker"
export DOCKER_LOG="$WORK/docker.log"
mailtest() { # args... -> output of mail-test.sh; sets rc
  out="$(env PATH="$WORK/bin:$PATH" SMTP_HOST=smtp.gmail.com SMTP_USER=owner@gmail.com SMTP_PASS=s3cr3t-app-pass \
    MAIL_FROM=owner@gmail.com "MAIL_FROM_NAME=Japan Trip" "${MT_ENV:-X=1}" "$SCRIPTS/mail-test.sh" "$@" 2>&1)"; rc=$?
}
rm -f "$DOCKER_LOG"
mailtest to@example.org --dry-run
expect_eq "mail-test.sh --dry-run succeeds" 0 "$rc"
expect_has "  shows the From in effect" "Japan Trip <owner@gmail.com>" "$out"
expect_has "  shows the SMTP host and port" "smtp.gmail.com:587 (starttls)" "$out"
expect_has "  says nothing was sent" "nothing was sent" "$out"
case "$out" in *s3cr3t-app-pass*) t_fail "mail-test.sh never prints the SMTP password (dry run)" ;; *) t_ok "mail-test.sh never prints the SMTP password (dry run)" ;; esac
[ ! -e "$DOCKER_LOG" ] && t_ok "  and does not start any container" || t_fail "  and does not start any container" "$(cat "$DOCKER_LOG")"
mailtest to@example.org
expect_eq "mail-test.sh sends through the backend image's mail tool" 0 "$rc"
expect_has "  runs mail-test.mjs for the recipient in a throwaway container" "run --rm --no-deps -T backend node /app/mail-test.mjs to@example.org" "$(cat "$DOCKER_LOG")"
expect_has "  reports success" "Test message sent to to@example.org" "$out"
case "$(cat "$DOCKER_LOG")$out" in *s3cr3t-app-pass*) t_fail "mail-test.sh never passes or prints the SMTP password" ;; *) t_ok "mail-test.sh never passes or prints the SMTP password" ;; esac
MT_ENV=DOCKER_STUB_RC=1 mailtest to@example.org
expect_eq "mail-test.sh fails (exit 1) when the mail server refuses" 1 "$rc"
expect_has "  shows the reason" "Username and Password not accepted" "$out"
expect_has "  and says the message was NOT sent" "NOT sent" "$out"
mailtest "not an address"
expect_eq "mail-test.sh: bad recipient is a usage error (2)" 2 "$rc"
mailtest
expect_eq "mail-test.sh: missing recipient is a usage error (2)" 2 "$rc"
MT_ENV=SMTP_USER=someone.else@gmail.com mailtest to@example.org --dry-run
expect_has "mail-test.sh warns that Gmail rewrites From to the account" "Gmail rewrites the From address" "$out"
MT_ENV=MAIL_FROM= mailtest to@example.org --dry-run
expect_eq "mail-test.sh: no sender configured fails (1)" 1 "$rc"
expect_has "  and asks for MAIL_FROM" "MAIL_FROM_NAME is set but MAIL_FROM (the address) is not" "$out"

# status.sh: the e-mail section (mail_status_report), without the Docker-dependent rest.
mailstatus() { # KEY=VAL... -> report text; sets rc = number of problems
  out="$( (
    for kv in "$@"; do export "${kv?}"; done
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"
    # shellcheck source=SCRIPTDIR/../scripts/lib/checks.sh
    . "$SCRIPTS/lib/checks.sh"
    problems=0
    bad() { fail "$*"; problems=$((problems + 1)); }
    resolve_mail_sender
    mail_status_report
    exit "$problems"
  ) 2>&1 )"; rc=$?
}
mailstatus MAIL_FROM=owner@gmail.com MAIL_FROM_NAME=Trip SMTP_HOST=smtp.gmail.com SMTP_USER=owner@gmail.com SMTP_PASS=s3cr3t-app-pass
expect_eq "status: Gmail setup with a matching account has no problem" 0 "$rc"
expect_has "  reports the From in effect" "From in effect: Trip <owner@gmail.com>" "$out"
expect_has "  reports SMTP configured" "SMTP configured: smtp.gmail.com:587 (starttls) as owner@gmail.com, password set" "$out"
expect_has "  flags the Gmail limits as approximate and to be verified" "approximately 500 messages a day (to be verified)" "$out"
expect_has "  and the 2-step verification requirement" "2-step verification" "$out"
case "$out" in *s3cr3t-app-pass*) t_fail "status never prints the SMTP password" ;; *) t_ok "status never prints the SMTP password" ;; esac
mailstatus MAIL_FROM=brand@gmail.com SMTP_HOST=smtp.gmail.com SMTP_USER=owner@gmail.com SMTP_PASS=x
expect_eq "status: Gmail account different from MAIL_FROM is a problem" 1 "$rc"
expect_has "  explains the rewrite" "Gmail rewrites From to the account address" "$out"
mailstatus MAIL_FROM=a@example.org SMTP_HOST=smtp.resend.com SMTP_USER=resend
expect_eq "status: SMTP login incomplete is a problem" 1 "$rc"
expect_has "  says the login is incomplete" "login incomplete" "$out"
mailstatus MAIL_FROM=a@example.org SMTP_HOST=
expect_has "status: empty SMTP_HOST is reported as not configured" "SMTP is not configured" "$out"
mailstatus SMTP_HOST=smtp.gmail.com
expect_has "status: no sender is reported" "no sender: set MAIL_FROM" "$out"
mailstatus MAIL_FROM=a@example.org SMTP_HOST=smtp.resend.com SMTP_USER=resend SMTP_PASS=k
case "$out" in *Gmail*) t_fail "status: no Gmail notes for other providers" ;; *) t_ok "status: no Gmail notes for other providers" ;; esac
base_env
"$SCRIPTS/gen-secrets.sh" >/dev/null 2>&1

# --- deploy defaults come from config/deploy-defaults.json ---------------------------------------
frontend() { # KEY=VAL... -> "<origin>|<base path>" or the error text
  (
    for kv in "$@"; do export "${kv?}"; done
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"
    load_config >/dev/null
    printf '%s|%s' "$FRONTEND_ORIGIN" "$FRONTEND_BASE_PATH"
  ) 2>&1
}
json_origin="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["pagesOrigin"])' "$HERE/../../../config/deploy-defaults.json")"
json_path="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["appBasePath"].rstrip("/"))' "$HERE/../../../config/deploy-defaults.json")"
base_env
expect_eq "FRONTEND_* default to config/deploy-defaults.json" "$json_origin|$json_path" "$(frontend)"
expect_eq "FRONTEND_* env vars override the JSON" "https://o.example|/p" "$(frontend FRONTEND_ORIGIN=https://o.example FRONTEND_BASE_PATH=/p)"
printf '{"pagesOrigin":"https://other.github.io","appBasePath":"/Other/"}' > "$WORK/dd.json"
expect_eq "a different JSON is honoured (trailing slash dropped)" "https://other.github.io|/Other" "$(frontend DEPLOY_DEFAULTS_FILE="$WORK/dd.json")"
expect_eq "the JSON is not needed when both env vars are set" "https://o.example|/p" \
  "$(frontend DEPLOY_DEFAULTS_FILE="$WORK/missing.json" FRONTEND_ORIGIN=https://o.example FRONTEND_BASE_PATH=/p)"
out="$(frontend DEPLOY_DEFAULTS_FILE="$WORK/missing.json")"
expect_has "missing JSON fails with a clear message" "missing.json not found" "$out"
expect_has "  and says how to fix it" "FRONTEND_ORIGIN in .env" "$out"
printf '{not json' > "$WORK/bad.json"
expect_has "invalid JSON fails with a clear message" "not valid JSON" "$(frontend DEPLOY_DEFAULTS_FILE="$WORK/bad.json")"
printf '{"pagesOrigin":"https://x.github.io"}' > "$WORK/nokey.json"
expect_has "a missing key fails with a clear message" 'non-empty string "appBasePath"' "$(frontend DEPLOY_DEFAULTS_FILE="$WORK/nokey.json")"
printf '{"pagesOrigin":"","appBasePath":"/x/"}' > "$WORK/empty.json"
expect_has "an empty value fails" 'non-empty string "pagesOrigin"' "$(frontend DEPLOY_DEFAULTS_FILE="$WORK/empty.json")"
printf '[1]' > "$WORK/arr.json"
expect_has "a non-object JSON fails" "not valid JSON" "$(frontend DEPLOY_DEFAULTS_FILE="$WORK/arr.json")"
if grep -n 'manudubo.github.io\|tplan' "$SCRIPTS/lib/common.sh" | grep -v '^[0-9]*:\s*#' | grep -q .; then
  t_fail "common.sh hard-codes no frontend origin/path"
else
  t_ok "common.sh hard-codes no frontend origin/path"
fi
"$SCRIPTS/gen-secrets.sh" >/dev/null 2>&1 # base_env above reset the secrets the compose checks below need

for bad in 'not-an-email' 'a b@example.com' 'x@y' '"><@example.com'; do
  out="$("$SCRIPTS/add-user.sh" "$bad" 2>&1)"; rc=$?
  expect_eq "add-user.sh refuses '$bad'" 1 "$rc"
done
expect_has "  and says why" "must be an email address" "$out"
if [ -d "$HERE/../terraform" ]; then
  t_fail "deploy/selfhost/terraform override files are gone (the production profile replaces them)"
else
  t_ok "no Terraform override files: keycloak-apply.sh uses profile=production"
fi
grep -q '"profile": "production"' "$SCRIPTS/keycloak-apply.sh" \
  && t_ok "keycloak-apply.sh applies profile=production" || t_fail "keycloak-apply.sh applies profile=production"

# --- backup.sh / restore.sh against a stateful fake docker (OPS-01/02/03) -------------------
# The fake keeps one "live" content string per database. pg_dump writes it into a
# "dump" (PGDUMP:<db>:<content>), pg_restore -l accepts only such dumps, DROP DATABASE
# forgets the content, pg_restore loads the dump's content back. This exercises the
# scripts' control flow (ordering, rotation, copies, failure paths), NOT real Postgres.
cp "$WORK/.env" "$WORK/.env.before-backup-tests"
FB="$WORK/bin-pg"; FAKE="$WORK/fakepg"; mkdir -p "$FB" "$FAKE"
cat > "$FB/docker" <<'EOS'
#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_LOG"
case "$1" in
  inspect) case "$*" in *State.Running*) echo true ;; *) echo healthy ;; esac; exit 0 ;;
  compose) exit 0 ;;
  exec) ;;
  cp) # docker cp <container>:<path> <dest>: the deletion ledger (ACC-01), absent until the test writes it
      if [ -f "$FAKE/ledger" ]; then cp "$FAKE/ledger" "$3"; exit 0; fi
      echo "Error response from daemon: Could not find the file /ledger/deleted-subs.log in container" >&2; exit 1 ;;
  *) exit 0 ;;
esac
shift; [ "$1" = -i ] && shift; shift   # exec [-i] <container>
tool="$1"; shift
db=""; sql=""; list=0; prev=""; kid=""
for a in "$@"; do
  case "$prev" in -d) db="$a" ;; -c) sql="$a" ;; -v) case "$a" in kid=*) kid="${a#kid=}" ;; esac ;; esac
  [ "$a" = -l ] && list=1
  prev="$a"
done
case "$tool" in
  node) echo 200 ;;
  pg_dump) [ -f "$FAKE/live-$db" ] || { echo "no database $db" >&2; exit 1; }
           printf 'PGDUMP:%s:%s' "$db" "$(cat "$FAKE/live-$db")" ;;
  pg_restore)
    content="$(cat)"
    case "$content" in PGDUMP:*) ;; *) echo "pg_restore: not a dump" >&2; exit 1 ;; esac
    if [ "$list" = 1 ]; then
      # A PostGIS dump (content POSTGIS...) lists the entries of a real pg_restore -l, trailing spaces included.
      case "$content" in PGDUMP:*:POSTGIS*) printf '%s\n' '7; 2615 30089917 SCHEMA - postgis travelmap' \
        '2; 3079 30089918 EXTENSION - postgis ' '3459; 0 0 COMMENT - EXTENSION postgis ' \
        '3450; 0 30090001 TABLE DATA postgis spatial_ref_sys postgres' '3452; 0 30090007 TABLE DATA public activities postgres' \
        '3460; 1259 30090010 INDEX public activities_geog_gist_idx travelmap' ;; esac
      exit 0
    fi
    case " $* " in *" -L "*) cp "$FAKE/restore-list" "$FAKE/used-list" ;; esac
    printf '%s' "${content#PGDUMP:*:}" > "$FAKE/live-$db"
    echo "RESTORE $db <- $content" >> "$FAKE_LOG" ;;
  sh) cat > "$FAKE/restore-list" ;;
  psql)
    if [ -n "$kid" ]; then cat > /dev/null; echo "LEDGER-DELETE $kid" >> "$FAKE_LOG"; exit 0; fi
    case "$sql" in
      "DROP DATABASE"*) d="${sql#*EXISTS }"; d="${d%% *}"; d="${d//\"/}"; rm -f "$FAKE/live-$d" ;;
      "CREATE DATABASE"*) [ "${FAKE_FAIL_CREATE:-}" = 1 ] && { echo "create failed" >&2; exit 1; }
                          d="${sql#*\"}"; d="${d%%\"*}"; : > "$FAKE/live-$d" ;;
      *pg_available_extensions*) [ "${FAKE_NO_POSTGIS:-}" = 1 ] && echo 0 || echo 1 ;;
      *"'realm'"*) printf 'credential 2\nrealm %s\nuser_entity 3\n' "${FAKE_REALMS:-1}" ;;
      *"'users'"*) printf 'activities 4\ndestinations 3\ntrips 2\nusers 1\n' ;;
    esac ;;
esac
exit 0
EOS
chmod +x "$FB/docker"
export FAKE FAKE_LOG="$WORK/fakepg.log"
BK="$WORK/bk"
pgenv() { env PATH="$FB:$PATH" BACKUP_DIR="$BK" SELFHOST_STATE_DIR="$WORK/state" "$@"; }
mk_backup() { # <name> <content>: a valid backup folder
  local d="$BK/$1"; mkdir -p "$d"
  printf 'PGDUMP:travelmap:%s' "$2" > "$d/travelmap.dump"
  printf 'PGDUMP:keycloak:%s-kc' "$2" > "$d/keycloak.dump"
  echo "A=1" > "$d/env"
  (cd "$d" && sha256sum -- * > SHA256SUMS)
}
fake_reset() { rm -rf "$BK" "$FAKE"/live-* "$FAKE/ledger" "$FAKE_LOG"; mkdir -p "$BK" "$FAKE"; echo LIVE0 > "$FAKE/live-travelmap"; echo LIVE0-kc > "$FAKE/live-keycloak"; }
base_env
leftovers() { find "$BK" -mindepth 1 -maxdepth 1 \( -name '.restore-src-*' -o -name '.incomplete-*' \) | wc -l | tr -d ' '; }
ndirs() { find "$BK" -mindepth 1 -maxdepth 1 -type d -name '20*' | wc -l | tr -d ' '; }
newest() { find "$BK" -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' | sort | tail -n 1; }

# OPS-02: BACKUP_KEEP=1, restore 'latest': the safety backup used to rotate the source away.
fake_reset; mk_backup 20250101-000000 SRC1
out="$(pgenv BACKUP_KEEP=1 "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
expect_eq "restore latest with BACKUP_KEEP=1 succeeds" 0 "$rc"
expect_has "  restores from the working copy, not the original folder" "RESTORE travelmap <- PGDUMP:travelmap:SRC1" "$(cat "$FAKE_LOG")"
expect_eq "  live app data is the backup's" "SRC1" "$(cat "$FAKE/live-travelmap")"
expect_eq "  live keycloak data is the backup's" "SRC1-kc" "$(cat "$FAKE/live-keycloak")"
expect_eq "  the selected backup and the safety backup both survive (no rotation)" 2 "$(ndirs)"
[ -d "$BK/20250101-000000" ] && t_ok "  source folder still exists" || t_fail "  source folder still exists"
expect_eq "  working copy removed on exit" 0 "$(leftovers)"
expect_eq "  safety backup holds the pre-restore data" "PGDUMP:travelmap:LIVE0" "$(cat "$BK/$(newest)/travelmap.dump")"
drop_line="$(grep -n 'DROP DATABASE IF EXISTS "travelmap"' "$FAKE_LOG" | head -1 | cut -d: -f1)"
restore_line="$(grep -n 'RESTORE travelmap' "$FAKE_LOG" | head -1 | cut -d: -f1)"
[ -n "$drop_line" ] && [ "$drop_line" -lt "$restore_line" ] && t_ok "  DROP precedes the restore" || t_fail "  DROP precedes the restore"
safety_dump_line="$(grep -n 'pg_dump' "$FAKE_LOG" | head -1 | cut -d: -f1)"
[ -n "$safety_dump_line" ] && [ "$safety_dump_line" -lt "$drop_line" ] && t_ok "  safety backup is taken before the DROP" || t_fail "  safety backup is taken before the DROP"

# Ficha 07: a dump with PostGIS. The extension is created by postgres in schema postgis before the restore,
# whose list leaves out only the superuser entries; the plain dump above never took this path.
expect_eq "a dump without PostGIS restores with no list and no extension" "" \
  "$(grep -E 'CREATE EXTENSION| -L ' "$FAKE_LOG")"
fake_reset; mk_backup 20250101-000000 POSTGIS1
out="$(pgenv "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
expect_eq "restore of a PostGIS dump succeeds" 0 "$rc"
expect_eq "  live app data is the backup's" "POSTGIS1" "$(cat "$FAKE/live-travelmap")"
log="$(cat "$FAKE_LOG")"
expect_has "  creates the extension schema owned by the app role" 'CREATE SCHEMA IF NOT EXISTS postgis AUTHORIZATION "travelmap"' "$log"
expect_has "  creates the extension in it, as postgres" "psql -U postgres -v ON_ERROR_STOP=1 -q -d travelmap -c CREATE EXTENSION IF NOT EXISTS postgis SCHEMA postgis" "$log"
ext_line="$(grep -n 'CREATE EXTENSION' "$FAKE_LOG" | head -1 | cut -d: -f1)"
restore_line="$(grep -n 'RESTORE travelmap' "$FAKE_LOG" | head -1 | cut -d: -f1)"
[ -n "$ext_line" ] && [ "$ext_line" -lt "$restore_line" ] && t_ok "  the extension exists before the restore" || t_fail "  the extension exists before the restore"
expect_has "  restores with the filtered list, as the owner role" "pg_restore -U postgres -d travelmap --no-owner --role=travelmap --exit-on-error -L /tmp/tplan-restore-travelmap.list" "$log"
expect_eq "  the list leaves out exactly the superuser entries" \
  "3452; 0 30090007 TABLE DATA public activities postgres|3460; 1259 30090010 INDEX public activities_geog_gist_idx travelmap" \
  "$(paste -sd'|' "$FAKE/used-list")"
expect_has "  and removes the list" "rm -f /tmp/tplan-restore-travelmap.list" "$log"
fake_reset; mk_backup 20250101-000000 POSTGIS1
out="$(pgenv FAKE_NO_POSTGIS=1 "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
expect_eq "a PostGIS dump on an image without PostGIS is refused" 1 "$rc"
expect_has "  says which image is needed" "uses PostGIS but this Postgres image has no PostGIS" "$out"
case "$(cat "$FAKE_LOG")" in *"compose"*" stop "*|*"DROP DATABASE"*) t_fail "  nothing stopped or dropped" ;; *) t_ok "  nothing stopped or dropped" ;; esac
expect_eq "  live data untouched" "LIVE0" "$(cat "$FAKE/live-travelmap")"

# OPS-02: restoring the OLDEST of N when the safety backup would push it out of BACKUP_KEEP.
fake_reset; mk_backup 20250101-000000 OLD; mk_backup 20250102-000000 MID; mk_backup 20250103-000000 NEW
out="$(pgenv BACKUP_KEEP=3 "$SCRIPTS/restore.sh" 20250101-000000 --yes 2>&1)"; rc=$?
expect_eq "restore the oldest of 3 with BACKUP_KEEP=3 succeeds" 0 "$rc"
expect_eq "  live app data is the oldest backup's" "OLD" "$(cat "$FAKE/live-travelmap")"
expect_eq "  all 3 backups plus the safety backup remain" 4 "$(ndirs)"
expect_eq "  working copy removed on exit" 0 "$(leftovers)"

# backup.sh rotation itself still works, and --no-rotate never deletes.
fake_reset; mk_backup 20250101-000000 A; mk_backup 20250102-000000 B
out="$(pgenv BACKUP_KEEP=2 "$SCRIPTS/backup.sh" --no-rotate 2>&1)"; rc=$?
expect_eq "backup.sh --no-rotate succeeds" 0 "$rc"
expect_eq "  keeps every backup" 3 "$(ndirs)"
expect_has "  says rotation was skipped" "Rotation skipped" "$out"
fake_reset; mk_backup 20250101-000000 A; mk_backup 20250102-000000 B
out="$(pgenv BACKUP_KEEP=2 "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "backup.sh rotates to BACKUP_KEEP" 2 "$(ndirs)"
[ ! -d "$BK/20250101-000000" ] && t_ok "  and removes the oldest" || t_fail "  and removes the oldest"

# OPS-02 (c): an unreadable dump is caught BEFORE services stop or anything is dropped.
fake_reset; mk_backup 20250101-000000 GOOD
printf 'garbage' > "$BK/20250101-000000/keycloak.dump"; (cd "$BK/20250101-000000" && rm SHA256SUMS && sha256sum -- * > SHA256SUMS)
out="$(pgenv "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
expect_eq "restore with an unreadable dump fails" 1 "$rc"
expect_has "  names the unreadable dump" "keycloak.dump is not readable" "$out"
case "$(cat "$FAKE_LOG")" in *"compose"*" stop "*|*"DROP DATABASE"*) t_fail "  nothing stopped or dropped" "$(cat "$FAKE_LOG")" ;; *) t_ok "  nothing stopped or dropped" ;; esac
expect_eq "  live data untouched" "LIVE0" "$(cat "$FAKE/live-travelmap")"
expect_eq "  working copy removed on exit" 0 "$(leftovers)"

# OPS-02 (d): a failure after the DROP prints the exact recovery command and leaves services stopped.
fake_reset; mk_backup 20250101-000000 SRC1
out="$(pgenv FAKE_FAIL_CREATE=1 "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
safety="$(newest)"
expect_eq "restore that fails after DROP exits non-zero" 1 "$rc"
expect_has "  says services are left stopped" "left STOPPED on purpose" "$out"
expect_has "  prints the recovery command with the safety backup name" "restore.sh $safety --only all --skip-safety-backup --yes" "$out"
case "$(cat "$FAKE_LOG")" in *"compose"*" up "*) t_fail "  services are not started on a half-restored database" ;; *) t_ok "  services are not started on a half-restored database" ;; esac
expect_eq "  working copy removed on exit" 0 "$(leftovers)"
rm -f "$FAKE_LOG"
out="$(pgenv "$SCRIPTS/restore.sh" "$safety" --only all --skip-safety-backup --yes 2>&1)"; rc=$?
expect_eq "  the printed recovery command works (no safety backup of the empty DB)" 0 "$rc"
expect_eq "  and brings back the pre-restore data" "LIVE0" "$(cat "$FAKE/live-travelmap")"

# Dry-run shows the restore-source safety and changes nothing.
fake_reset; mk_backup 20250101-000000 SRC1
out="$(pgenv "$SCRIPTS/restore.sh" latest --dry-run 2>&1)"; rc=$?
expect_eq "restore --dry-run succeeds" 0 "$rc"
expect_has "  mentions the rotation-proof working copy" ".restore-src-<stamp>" "$out"
expect_has "  mentions the non-rotating safety backup" "backup.sh --no-rotate" "$out"
expect_eq "  creates no backup" 1 "$(ndirs)"
expect_eq "  working copy not created" 0 "$(leftovers)"

# OPS-01: the drill restores Keycloak too and cleans both temporary databases.
fake_reset; mk_backup 20250101-000000 SRC1
out="$(pgenv "$SCRIPTS/restore.sh" --drill 2>&1)"; rc=$?
expect_eq "drill succeeds" 0 "$rc"
expect_has "  restores the Keycloak dump into keycloak_drill" "RESTORE keycloak_drill <- PGDUMP:keycloak:SRC1-kc" "$(cat "$FAKE_LOG")"
expect_has "  compares the realm count" "realm" "$out"
expect_has "  compares user_entity" "user_entity" "$out"
expect_has "  compares credential" "credential" "$out"
[ ! -e "$FAKE/live-keycloak_drill" ] && [ ! -e "$FAKE/live-travelmap_drill" ] && t_ok "  both drill databases are dropped at the end" || t_fail "  both drill databases are dropped at the end"
expect_eq "  live data untouched" "LIVE0" "$(cat "$FAKE/live-travelmap")"
out="$(pgenv FAKE_REALMS=0 "$SCRIPTS/restore.sh" --drill 2>&1)"; rc=$?
expect_eq "drill fails when the restored Keycloak has no realm" 1 "$rc"
[ ! -e "$FAKE/live-keycloak_drill" ] && t_ok "  and still cleans up" || t_fail "  and still cleans up"

# ACC-01: deleted accounts stay deleted after a restore. The ledger (a Docker volume, outside the backups) is
# replayed: app rows right after the app database is restored, Keycloak users once Keycloak is healthy, and the
# backend starts only after both.
ID1=0b1f6c2e-8d3a-4c55-9a40-2f6a7d1e9b10; ID2=11111111-2222-4333-8444-555555555555
# shellcheck disable=SC2016  # the command is run later by bash -c, $1 must stay literal
KCDEL='echo "KC-DELETE $1" >> "$FAKE_LOG"'
fake_reset; mk_backup 20250101-000000 SRC1
printf '%s 2026-10-28T12:00:00.000Z\n%s 2026-10-29T01:02:03.000Z\n%s 2026-10-29T05:00:00.000Z\n' "$ID1" "$ID2" "$ID1" > "$FAKE/ledger"
out="$(pgenv LEDGER_KC_DELETE_CMD="$KCDEL" "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
expect_eq "restore replays the deletion ledger" 0 "$rc"
log="$(cat "$FAKE_LOG")"
expect_has "  app row of the first deleted account is deleted again" "LEDGER-DELETE $ID1" "$log"
expect_has "  app row of the second one too" "LEDGER-DELETE $ID2" "$log"
expect_eq "  an id that is on two lines is deleted once (app)" 1 "$(grep -c "LEDGER-DELETE $ID1" "$FAKE_LOG")"
expect_has "  Keycloak users are deleted again" "KC-DELETE $ID1" "$log"
expect_eq "  an id that is on two lines is deleted once (Keycloak)" 1 "$(grep -c "KC-DELETE $ID1" "$FAKE_LOG")"
expect_has "  says how many accounts" "2 account(s) to delete again" "$out"
restore_line="$(grep -n 'RESTORE travelmap' "$FAKE_LOG" | head -1 | cut -d: -f1)"
app_line="$(grep -n 'LEDGER-DELETE' "$FAKE_LOG" | head -1 | cut -d: -f1)"
kc_line="$(grep -n 'KC-DELETE' "$FAKE_LOG" | head -1 | cut -d: -f1)"
backend_up_line="$(grep -n 'compose.* up -d backend' "$FAKE_LOG" | head -1 | cut -d: -f1)"
kc_up_line="$(grep -n 'compose.* up -d keycloak' "$FAKE_LOG" | head -1 | cut -d: -f1)"
[ "$restore_line" -lt "$app_line" ] && t_ok "  app rows are deleted right after the database is restored" || t_fail "  app rows are deleted right after the database is restored" "$log"
[ "$app_line" -lt "$kc_up_line" ] && t_ok "  and before any service starts" || t_fail "  and before any service starts" "$log"
[ "$kc_up_line" -lt "$kc_line" ] && [ "$kc_line" -lt "$backend_up_line" ] && t_ok "  Keycloak users go once Keycloak is up, before the backend starts" || t_fail "  Keycloak users go once Keycloak is up, before the backend starts" "$log"

fake_reset; mk_backup 20250101-000000 SRC1
out="$(pgenv "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
expect_eq "restore with no ledger (nobody deleted yet) succeeds" 0 "$rc"
expect_has "  says there is nothing to replay" "Nothing to replay" "$out"
case "$(cat "$FAKE_LOG")" in *LEDGER-DELETE*|*KC-DELETE*) t_fail "  deletes nothing" ;; *) t_ok "  deletes nothing" ;; esac

fake_reset; mk_backup 20250101-000000 SRC1; printf '%s 2026-10-28T12:00:00.000Z\n' "$ID1" > "$FAKE/ledger"
out="$(pgenv LEDGER_KC_DELETE_CMD='exit 1' "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
expect_eq "restore whose Keycloak replay fails exits non-zero" 1 "$rc"
expect_has "  says Keycloak refused" "Keycloak refused to delete $ID1" "$out"
expect_has "  leaves the services stopped" "left STOPPED on purpose" "$out"
case "$(cat "$FAKE_LOG")" in *"up -d backend"*) t_fail "  the backend is NOT started" ;; *) t_ok "  the backend is NOT started" ;; esac

fake_reset; mk_backup 20250101-000000 SRC1; printf '%s 2026-10-28T12:00:00.000Z\n' "$ID1" > "$FAKE/ledger"
out="$(pgenv LEDGER_DB_DELETE_CMD='exit 1' LEDGER_KC_DELETE_CMD="$KCDEL" "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
expect_eq "restore whose app replay fails exits non-zero, before any service starts" 1 "$rc"
case "$(cat "$FAKE_LOG")" in *"compose"*" up "*) t_fail "  nothing is started" ;; *) t_ok "  nothing is started" ;; esac

fake_reset; mk_backup 20250101-000000 SRC1; printf '%s 2026-10-28T12:00:00.000Z\n' "$ID1" > "$FAKE/ledger"
out="$(pgenv LEDGER_KC_DELETE_CMD="$KCDEL" "$SCRIPTS/restore.sh" latest --only app --yes 2>&1)"; rc=$?
expect_eq "restore --only app replays the app rows but leaves Keycloak alone" 0 "$rc"
expect_has "  app row" "LEDGER-DELETE $ID1" "$(cat "$FAKE_LOG")"
case "$(cat "$FAKE_LOG")" in *KC-DELETE*) t_fail "  no Keycloak delete" ;; *) t_ok "  no Keycloak delete" ;; esac

# replay-ledger.sh on its own: ids are validated (no injection), --dry-run changes nothing, arguments are required.
fake_reset
printf '%s ok\nnot an id; DROP TABLE users\n\n%s x\n' "$ID1" "$ID2" > "$FAKE/ledger"
out="$(pgenv LEDGER_KC_DELETE_CMD="$KCDEL" "$SCRIPTS/replay-ledger.sh" --app --keycloak 2>&1)"; rc=$?
expect_eq "replay-ledger.sh succeeds" 0 "$rc"
expect_has "  skips a line that is not an id" "skipping a ledger line that is not a Keycloak id" "$out"
expect_eq "  deletes exactly the two valid ids (app)" 2 "$(grep -c LEDGER-DELETE "$FAKE_LOG")"
case "$(cat "$FAKE_LOG")" in *"DROP TABLE"*) t_fail "  the bad line never reaches a command" ;; *) t_ok "  the bad line never reaches a command" ;; esac
rm -f "$FAKE_LOG"
out="$(pgenv "$SCRIPTS/replay-ledger.sh" --app --keycloak --dry-run 2>&1)"; rc=$?
expect_eq "replay-ledger.sh --dry-run succeeds" 0 "$rc"
expect_has "  lists what it would do" "[dry-run] would delete the app row of $ID1" "$out"
case "$(cat "$FAKE_LOG" 2>/dev/null)" in *LEDGER-DELETE*|*KC-DELETE*) t_fail "  and changes nothing" ;; *) t_ok "  and changes nothing" ;; esac
out="$(pgenv "$SCRIPTS/replay-ledger.sh" 2>&1)"; rc=$?
expect_eq "replay-ledger.sh with no target fails" 1 "$rc"
expect_has "  says what to pass" "--app and/or --keycloak" "$out"
out="$(pgenv LEDGER_READ_CMD='exit 3' "$SCRIPTS/replay-ledger.sh" --app 2>&1)"; rc=$?
expect_eq "an unreadable ledger fails closed" 1 "$rc"
expect_has "  and says not to start the backend" "Do not start the backend" "$out"

# sweep-accounts.sh runs the backend image's sweep in a throwaway container; dry run unless --apply.
fake_reset
out="$(pgenv "$SCRIPTS/sweep-accounts.sh" 2>&1)"; rc=$?
expect_eq "sweep-accounts.sh (dry run) succeeds" 0 "$rc"
expect_has "  runs the bundled sweep in a throwaway backend container" "run --rm --no-deps -T backend node /app/sweep-accounts.mjs" "$(cat "$FAKE_LOG")"
case "$(cat "$FAKE_LOG")" in *"--apply"*) t_fail "  without --apply it never passes --apply" ;; *) t_ok "  without --apply it never passes --apply" ;; esac
rm -f "$FAKE_LOG"
out="$(pgenv "$SCRIPTS/sweep-accounts.sh" --apply --max 5 2>&1)"; rc=$?
expect_eq "sweep-accounts.sh --apply --max 5 succeeds" 0 "$rc"
expect_has "  passes both to the sweep" "sweep-accounts.mjs --apply --max 5" "$(cat "$FAKE_LOG")"
out="$(pgenv "$SCRIPTS/sweep-accounts.sh" --max many 2>&1)"; rc=$?
expect_eq "sweep-accounts.sh with a bad --max exits 2" 2 "$rc"
out="$(pgenv "$SCRIPTS/sweep-accounts.sh" --delete-all 2>&1)"; rc=$?
expect_eq "sweep-accounts.sh with an unknown argument exits 2" 2 "$rc"

# OPS-02: a stub age (stands in for the real one, which backend/tests/system/encrypted-backup.test.ts uses
# against a real Postgres): "encrypts" by writing the age header and base64, refuses to decrypt with another key.
cat > "$FB/age" <<'EOS'
#!/usr/bin/env bash
echo "age $*" >> "$FAKE_LOG"
mode=enc; out=""; ident=""; in=""
while [ $# -gt 0 ]; do
  case "$1" in
    -d) mode=dec; shift ;;
    -R|-r) shift 2 ;;
    -i) ident="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    *) in="$1"; shift ;;
  esac
done
if [ "$mode" = enc ]; then
  { echo "age-encryption.org/v1"; base64 -w0; echo; } > "$out"
else
  grep -q 'AGE-SECRET-KEY-STUB' "$ident" || { echo "age: no identity matched" >&2; exit 1; }
  tail -n +2 "$in" | base64 -d > "$out"
fi
EOS
chmod +x "$FB/age"
printf '# public key only\nage1stubrecipient0000000000000000000000000000000000000000000000\n' > "$WORK/recipients.txt"
printf 'AGE-SECRET-KEY-STUB\n' > "$WORK/stub-identity.txt"
encenv() { pgenv BACKUP_AGE_RECIPIENTS_FILE="$WORK/recipients.txt" "$@"; }

# OPS-03: off-site failure is a failure, and nothing is rotated before the off-site copy works.
cat > "$FB/rclone" <<'EOS'
#!/usr/bin/env bash
echo "rclone $*" >> "$FAKE_LOG"
case "$1" in
  copy) echo "BACKUPS-AT-RCLONE-TIME: $(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '20*' | wc -l | tr -d ' ')" >> "$FAKE_LOG"
        exit "${RCLONE_RC:-0}" ;;
  check) exit "${RCLONE_CHECK_RC:-0}" ;;
  lsf) [ -f "$FAKE/remote-dirs" ] && cat "$FAKE/remote-dirs"; exit 0 ;;
  purge) exit 0 ;;
esac
exit 0
EOS
chmod +x "$FB/rclone"
fake_reset; mk_backup 20250101-000000 A; mk_backup 20250102-000000 B
out="$(encenv BACKUP_KEEP=1 BACKUP_RCLONE_REMOTE=r:tm "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "backup.sh succeeds when rclone succeeds" 0 "$rc"
expect_has "  the off-site copy ran while all 3 backups still existed (rotation comes after)" "BACKUPS-AT-RCLONE-TIME: 3" "$(cat "$FAKE_LOG")"
expect_has "  and is checked against the local backup" "rclone check" "$(cat "$FAKE_LOG")"
expect_eq "  then rotates" 1 "$(ndirs)"
fake_reset; mk_backup 20250101-000000 A; mk_backup 20250102-000000 B
out="$(encenv RCLONE_RC=1 BACKUP_KEEP=1 BACKUP_RCLONE_REMOTE=r:tm "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "backup.sh fails when rclone fails" 1 "$rc"
expect_has "  says old backups were not rotated" "NOT rotated" "$out"
expect_eq "  nothing was deleted (2 old + the new one)" 3 "$(ndirs)"
fake_reset; mk_backup 20250101-000000 A; mk_backup 20250102-000000 B
out="$(encenv RCLONE_CHECK_RC=1 BACKUP_KEEP=1 BACKUP_RCLONE_REMOTE=r:tm "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "backup.sh fails when the off-site copy does not match" 1 "$rc"
expect_eq "  nothing was deleted" 3 "$(ndirs)"

# OPS-02: the off-site copy is rotated too (only folders named like a backup), and never gets a plaintext backup.
fake_reset
printf '20250101-000000/\n20250102-000000/\n20250103-000000/\nnotes/\n' > "$FAKE/remote-dirs"
out="$(encenv BACKUP_KEEP=2 BACKUP_RCLONE_REMOTE=r:tm "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "backup.sh rotates the off-site copy" 0 "$rc"
expect_has "  purges the oldest off-site backup" "rclone purge r:tm/20250101-000000" "$(cat "$FAKE_LOG")"
expect_eq "  and only that one" 1 "$(grep -c 'rclone purge' "$FAKE_LOG")"
case "$(cat "$FAKE_LOG")" in *"purge r:tm/notes"*) t_fail "  never touches a folder that is not a backup" ;; *) t_ok "  never touches a folder that is not a backup" ;; esac
fake_reset
printf '20250101-000000/\n20250102-000000/\n20250103-000000/\n' > "$FAKE/remote-dirs"
out="$(encenv BACKUP_KEEP=1 BACKUP_OFFSITE_KEEP=0 BACKUP_RCLONE_REMOTE=r:tm "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "BACKUP_OFFSITE_KEEP=0 never deletes off-site" 0 "$(grep -c 'rclone purge' "$FAKE_LOG")"
rm -f "$FAKE/remote-dirs"
fake_reset; mk_backup 20250101-000000 A; mk_backup 20250102-000000 B
out="$(pgenv BACKUP_KEEP=1 BACKUP_RCLONE_REMOTE=r:tm "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "an unencrypted backup is never copied off-site" 1 "$rc"
expect_has "  says why and where the fix is" "docs/security/backups-cifrados.md" "$out"
case "$(cat "$FAKE_LOG")" in *"rclone copy"*) t_fail "  rclone never ran" ;; *) t_ok "  rclone never ran" ;; esac
expect_eq "  keeps the old backups and the new local one" 3 "$(ndirs)"
rm -f "$FB/rclone"
if command -v rclone >/dev/null 2>&1; then
  printf 'skip rclone-missing test (rclone is installed on this host)\n'
else
  fake_reset; mk_backup 20250101-000000 A; mk_backup 20250102-000000 B
  out="$(encenv BACKUP_KEEP=1 BACKUP_RCLONE_REMOTE=r:tm "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
  expect_eq "backup.sh fails when BACKUP_RCLONE_REMOTE is set but rclone is missing" 1 "$rc"
  expect_has "  says why" "rclone is not installed" "$out"
  expect_eq "  keeps the old backups and the new local one" 3 "$(ndirs)"
fi

# OPS-02: the recipients file holds public keys only.
fake_reset
printf 'AGE-SECRET-KEY-1NOTAREALKEY\n' > "$WORK/bad-recipients.txt"
out="$(pgenv BACKUP_AGE_RECIPIENTS_FILE="$WORK/bad-recipients.txt" "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "a private key in BACKUP_AGE_RECIPIENTS_FILE is refused" 1 "$rc"
expect_has "  says only the public key belongs on the server" "Only the public key (age1...) belongs on the server" "$out"
expect_eq "  and makes no backup" 0 "$(ndirs)"
printf 'not a key\n' > "$WORK/bad-recipients.txt"
out="$(pgenv BACKUP_AGE_RECIPIENTS_FILE="$WORK/bad-recipients.txt" "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "a recipients file without an age1 key is refused" 1 "$rc"
out="$(pgenv BACKUP_AGE_RECIPIENTS_FILE="$WORK/missing.txt" "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "a missing recipients file is refused" 1 "$rc"
expect_eq "  no backup from either" 0 "$(ndirs)"

# OPS-02: the encrypted backup holds only .age files and the checksums; the ledger is inside.
fake_reset; printf '%s 2026-10-28T12:00:00.000Z\n' "$ID1" > "$FAKE/ledger"
out="$(encenv "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "encrypted backup.sh succeeds" 0 "$rc"
nb="$BK/$(newest)"
expect_eq "  files are the five .age files and SHA256SUMS" \
  "SHA256SUMS deletion-ledger.log.age env.age keycloak.dump.age terraform.tar.gz.age travelmap.dump.age" \
  "$(find "$nb" -mindepth 1 -printf '%f\n' | LC_ALL=C sort | tr '\n' ' ' | sed 's/ $//')"
expect_has "  the ledger copy is in the backup" "$ID1" "$(tail -n +2 "$nb/deletion-ledger.log.age" | base64 -d)"
expect_eq "  nothing is left next to it" 0 "$(leftovers)"
expect_has "  --list says encrypted" "encrypted" "$(pgenv "$SCRIPTS/backup.sh" --list 2>&1)"

# OPS-02: restoring an encrypted backup needs the key, and a wrong key changes nothing.
fake_reset; out="$(encenv "$SCRIPTS/backup.sh" 2>&1)"; echo LIVE1 > "$FAKE/live-travelmap"; rm -f "$FAKE_LOG"
out="$(encenv "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
expect_eq "restore of an encrypted backup without --identity fails" 1 "$rc"
expect_has "  says to pass the key" "--identity" "$out"
printf 'AGE-SECRET-KEY-OTHER\n' > "$WORK/wrong-identity.txt"
out="$(encenv "$SCRIPTS/restore.sh" latest --yes --identity "$WORK/wrong-identity.txt" 2>&1)"; rc=$?
expect_eq "restore with the wrong key fails" 1 "$rc"
expect_has "  says nothing was changed" "Nothing was changed" "$out"
expect_eq "  live data untouched" LIVE1 "$(cat "$FAKE/live-travelmap")"
case "$(cat "$FAKE_LOG")" in *"compose"*" stop "*) t_fail "  no service was stopped" ;; *) t_ok "  no service was stopped" ;; esac
expect_eq "  no working copy left" 0 "$(leftovers)"
out="$(encenv "$SCRIPTS/restore.sh" latest --yes --identity "$WORK/stub-identity.txt" 2>&1)"; rc=$?
expect_eq "restore with the key succeeds" 0 "$rc"
expect_eq "  live app data is the backup's" LIVE0 "$(cat "$FAKE/live-travelmap")"
expect_eq "  no decrypted working copy left" 0 "$(leftovers)"
out="$(encenv "$SCRIPTS/restore.sh" --drill --identity "$WORK/stub-identity.txt" 2>&1)"; rc=$?
expect_eq "the drill decrypts and restores an encrypted backup" 0 "$rc"
expect_eq "  and leaves no decrypted copy" 0 "$(leftovers)"
out="$(encenv "$SCRIPTS/restore.sh" --drill --identity - < "$WORK/stub-identity.txt" 2>&1)"; rc=$?
expect_eq "--identity - reads the key from standard input" 0 "$rc"

# OPS-02: the ledger copy inside the backup is replayed too, and its missing lines go back into the live ledger
# (a server rebuilt from an off-site backup starts with an empty ledger volume).
fake_reset; mk_backup 20250101-000000 SRC1
printf '%s 2026-10-29T01:02:03.000Z\nnot an id; rm -rf /\n' "$ID2" > "$BK/20250101-000000/deletion-ledger.log"
(cd "$BK/20250101-000000" && rm SHA256SUMS && sha256sum -- * > SHA256SUMS)
printf '%s 2026-10-28T12:00:00.000Z\n' "$ID1" > "$FAKE/ledger"
# shellcheck disable=SC2016  # run later by bash -c
APPEND='while read -r l; do echo "LEDGER-APPEND $l" >> "$FAKE_LOG"; done'
out="$(pgenv LEDGER_KC_DELETE_CMD="$KCDEL" LEDGER_APPEND_CMD="$APPEND" "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
expect_eq "restore replays the backup's ledger copy" 0 "$rc"
log="$(cat "$FAKE_LOG")"
expect_has "  the live ledger's account" "LEDGER-DELETE $ID1" "$log"
expect_has "  the account only in the backup's copy (app)" "LEDGER-DELETE $ID2" "$log"
expect_has "  and in Keycloak" "KC-DELETE $ID2" "$log"
expect_has "  writes the missing line back into the live ledger" "LEDGER-APPEND $ID2 2026-10-29T01:02:03.000Z" "$log"
expect_eq "  once, and only the missing valid one" 1 "$(grep -c 'LEDGER-APPEND' "$FAKE_LOG")"
append_line="$(grep -n 'LEDGER-APPEND' "$FAKE_LOG" | head -1 | cut -d: -f1)"
up_line="$(grep -n 'compose.* up ' "$FAKE_LOG" | head -1 | cut -d: -f1)"
[ "$append_line" -lt "$up_line" ] && t_ok "  before any service starts" || t_fail "  before any service starts" "$log"
fake_reset; mk_backup 20250101-000000 SRC1
printf '%s 2026-10-29T01:02:03.000Z\n' "$ID2" > "$BK/20250101-000000/deletion-ledger.log"
(cd "$BK/20250101-000000" && rm SHA256SUMS && sha256sum -- * > SHA256SUMS)
out="$(pgenv LEDGER_KC_DELETE_CMD="$KCDEL" LEDGER_APPEND_CMD="$APPEND" "$SCRIPTS/restore.sh" latest --only keycloak --yes 2>&1)"; rc=$?
expect_eq "restore --only keycloak replays the backup's copy in Keycloak" 0 "$rc"
expect_has "  deletes the user" "KC-DELETE $ID2" "$(cat "$FAKE_LOG")"
expect_has "  and writes the line back" "LEDGER-APPEND $ID2" "$(cat "$FAKE_LOG")"
fake_reset; mk_backup 20250101-000000 SRC1
printf '%s 2026-10-29T01:02:03.000Z\n' "$ID2" > "$BK/20250101-000000/deletion-ledger.log"
(cd "$BK/20250101-000000" && rm SHA256SUMS && sha256sum -- * > SHA256SUMS)
out="$(pgenv LEDGER_KC_DELETE_CMD="$KCDEL" LEDGER_APPEND_CMD='exit 1' "$SCRIPTS/restore.sh" latest --yes 2>&1)"; rc=$?
expect_eq "restore fails when the ledger cannot be written back" 1 "$rc"
expect_has "  says why" "Could not write the backup's ledger lines" "$out"
case "$(cat "$FAKE_LOG")" in *"compose"*" up "*) t_fail "  nothing is started" ;; *) t_ok "  nothing is started" ;; esac
fake_reset; out="$(pgenv LEDGER_READ_CMD='exit 3' "$SCRIPTS/backup.sh" 2>&1)"; rc=$?
expect_eq "backup.sh fails when the ledger exists but cannot be read" 1 "$rc"
expect_eq "  and keeps no partial backup" 0 "$(ndirs)"

cp "$WORK/.env.before-backup-tests" "$WORK/.env"

# --- docker compose config for every mode --------------------------------------------------
if docker compose version >/dev/null 2>&1; then
  check_compose() { # <label> <expected services> KEY=VAL...
    local label="$1" want="$2"; shift 2
    local got
    got="$(
      for kv in "$@"; do export "${kv?}"; done
      # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
      . "$SCRIPTS/lib/common.sh"
      load_config >/dev/null
      compose config --services 2>&1 | sort | tr '\n' ' '
    )"
    expect_eq "compose services: $label" "$want" "$got"
  }
  check_compose single-host "backend keycloak postgres proxy "
  check_compose "subdomains+cloudflared" "backend cloudflared keycloak postgres proxy " \
    HOST_MODE=subdomains DOMAIN=example.com CLOUDFLARE_TUNNEL_TOKEN=t
  check_compose "subdomains+caddy" "backend keycloak postgres proxy-public " \
    HOST_MODE=subdomains DOMAIN=example.com INGRESS=caddy ACME_EMAIL=a@b.c
  published="$(
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"; load_config >/dev/null
    compose config --format json | python3 -c '
import json, sys
c = json.load(sys.stdin)
print(" ".join(sorted("%s:%s" % (p.get("host_ip") or "0.0.0.0", p["published"]) for s in c["services"].values() for p in s.get("ports", []))))'
  )"
  expect_eq "single-host publishes only on 127.0.0.1 (proxy, Keycloak, tailnet admin listener)" "127.0.0.1:28080 127.0.0.1:28081 127.0.0.1:28082" "$published"
  # HOST-FE-01: with FRONTEND_MODE=selfhost the proxy is BUILT from the frontend Dockerfile (same services,
  # same ports); in pages mode it stays the stock Caddy image.
  check_compose "single-host selfhost" "backend keycloak postgres proxy " FRONTEND_MODE=selfhost
  proxy_json() { # KEY=VAL... -> "<build target>|<image>|<FRONTEND_MODE env>|<VITE_API_URL>|<VITE_BASE>|<ports>"
    (
      for kv in "$@"; do export "${kv?}"; done
      # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
      . "$SCRIPTS/lib/common.sh"; load_config >/dev/null
      compose config --format json | python3 -c '
import json, sys
p = json.load(sys.stdin)["services"]["proxy"]
b = p.get("build") or {}
a = b.get("args") or {}
print("|".join([b.get("target", "-"), p["image"], (p.get("environment") or {}).get("FRONTEND_MODE", "-"), a.get("VITE_API_URL", "-"), a.get("VITE_BASE", "-"),
  ",".join(sorted("%s:%s" % (x.get("host_ip") or "0.0.0.0", x["published"]) for x in p.get("ports", [])))]))'
    )
  }
  # A3: the proxy also publishes the tailnet-only admin listener, on 127.0.0.1 too.
  # OPS-03: the stock Caddy image is whatever the compose default says (tag, or tag@sha256 once pinned).
  # shellcheck disable=SC2016  # the literal ${CADDY_IMAGE:-...} text of the compose file
  caddy_default="$(sed -n 's/^  image: \${CADDY_IMAGE:-\(.*\)}$/\1/p' "$HERE/../docker-compose.prod.yml")"
  expect_eq "compose (selfhost): proxy builds target proxy, tagged by project, same-origin args, still 127.0.0.1 only" \
    "proxy|travelmap-proxy:local|selfhost|/api|/|127.0.0.1:28080,127.0.0.1:28082" "$(proxy_json FRONTEND_MODE=selfhost)"
  expect_eq "compose (pages): proxy is the stock Caddy image, nothing built, no FRONTEND_MODE" \
    "-|$caddy_default|-|-|-|127.0.0.1:28080,127.0.0.1:28082" "$(proxy_json)"
  expect_eq "compose: KC_ADMIN_PROXY_PORT moves the tailnet admin listener, still on 127.0.0.1" \
    "-|$caddy_default|-|-|-|127.0.0.1:28080,127.0.0.1:39082" "$(proxy_json KC_ADMIN_PROXY_PORT=39082)"
  # Ficha 01: the Postgres data volume follows POSTGRES_VOLUME (only a declared one), PGDATA stays on the mount point.
  pg_json() { # KEY=VAL... -> "<volume source>:<target>|<PGDATA>|<image>"
    (
      for kv in "$@"; do export "${kv?}"; done
      # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
      . "$SCRIPTS/lib/common.sh"; load_config >/dev/null
      compose config --format json 2>&1 | python3 -c '
import json, sys
raw = sys.stdin.read()
try:
    p = json.loads(raw)["services"]["postgres"]
except Exception:
    print("error"); sys.exit(0)
v = [x for x in p.get("volumes", []) if x.get("target") == "/var/lib/postgresql/data"]
print("|".join([",".join("%s:%s" % (x.get("source"), x["target"]) for x in v), (p.get("environment") or {}).get("PGDATA", "-"), p["image"]]))'
    )
  }
  # shellcheck disable=SC2016  # the literal ${POSTGRES_IMAGE:-...} text of the compose file
  pg_default="$(sed -n 's/^    image: \${POSTGRES_IMAGE:-\(.*\)}$/\1/p' "$HERE/../docker-compose.prod.yml")"
  expect_eq "compose: Postgres keeps volume pgdata and its image by default, PGDATA written out" \
    "pgdata:/var/lib/postgresql/data|/var/lib/postgresql/data|$pg_default" "$(pg_json)"
  pg18="docker.io/postgis/postgis:18-3.7-alpine@sha256:$(printf '%064d' 18)"
  expect_eq "compose: POSTGRES_IMAGE and POSTGRES_VOLUME=pgdata18 switch both, same mount point and PGDATA" \
    "pgdata18:/var/lib/postgresql/data|/var/lib/postgresql/data|$pg18" "$(pg_json POSTGRES_IMAGE="$pg18" POSTGRES_VOLUME=pgdata18)"
  expect_eq "compose: an undeclared POSTGRES_VOLUME is refused (no silent new empty volume)" "error" "$(pg_json POSTGRES_VOLUME=typo)"
else
  printf 'skip docker compose checks (no docker compose CLI)\n'
fi

# --- per-IP sign-up throttle wiring (REG-06; behaviour: tests/signup-throttle.test.sh) --------
snip="$(cat "$HERE/../caddy/snippets.caddy")"
expect_has "caddy: registration POSTs go through forward_auth to the backend gate" "forward_auth backend:8787" "$snip"
expect_has "caddy: the gate path is /internal/signup-gate (not under the published /api)" "uri /internal/signup-gate" "$snip"
expect_has "caddy: only POST to login-actions/registration is gated" 'path_regexp ^/auth/realms/[^/]+/login-actions/registration/?$' "$snip"
expect_has "caddy: the client address is set by the proxy, overwriting the client's header" "header_up X-Signup-Client {client_ip}" "$snip"
for c in single-host subdomains-tunnel subdomains-https; do
  expect_has "Caddyfile $c uses the shared keycloak routes (so it gets the sign-up gate)" "import keycloak_routes" "$(cat "$HERE/../caddy/$c.Caddyfile")"
done
compose_txt="$(cat "$HERE/../docker-compose.prod.yml")"
# shellcheck disable=SC2016  # the literal ${...} text in the compose file is what is checked
expect_has "compose passes SIGNUP_THROTTLE_LIMIT to the backend" 'SIGNUP_THROTTLE_LIMIT: ${SIGNUP_THROTTLE_LIMIT:-}' "$compose_txt"
# shellcheck disable=SC2016  # same: the literal ${...} text
expect_has "compose passes SIGNUP_THROTTLE_WINDOW_MIN to the backend" 'SIGNUP_THROTTLE_WINDOW_MIN: ${SIGNUP_THROTTLE_WINDOW_MIN:-}' "$compose_txt"
envex="$(cat "$HERE/../.env.example")"
expect_has ".env.example documents SIGNUP_THROTTLE_LIMIT (empty = safe default)" "SIGNUP_THROTTLE_LIMIT=" "$envex"
expect_has ".env.example documents SIGNUP_THROTTLE_WINDOW_MIN" "SIGNUP_THROTTLE_WINDOW_MIN=" "$envex"
selfhost_doc="$(cat "$HERE/../../../docs/SELF-HOSTING.md")"
expect_has "SELF-HOSTING.md documents the sign-up throttle" "SIGNUP_THROTTLE_LIMIT" "$selfhost_doc"

# Rendering: with a caddy binary (CADDY_BIN or PATH), the three real Caddyfiles adapt, and every
# one carries the gate in its Keycloak route (no Docker needed).
caddy_bin="${CADDY_BIN:-$(command -v caddy || true)}"
if [ -n "$caddy_bin" ]; then
  mkdir -p "$WORK/caddyrender"
  cp "$HERE"/../caddy/*.caddy "$WORK/caddyrender/"
  for c in single-host subdomains-tunnel subdomains-https; do
    sed "s#/etc/caddy/#$WORK/caddyrender/#g" "$HERE/../caddy/$c.Caddyfile" > "$WORK/caddyrender/$c.Caddyfile"
    out="$(PUBLIC_HOST=x.ts.net DOMAIN=example.com ACME_EMAIL=a@example.com "$caddy_bin" adapt --config "$WORK/caddyrender/$c.Caddyfile" --adapter caddyfile 2>&1)"
    expect_has "Caddyfile $c adapts and contains the sign-up gate" "/internal/signup-gate" "$out"
    expect_has "Caddyfile $c: the gate precedes the Keycloak proxy of that route (forward_auth handler)" "handle_response" "$out"
  done
else
  printf 'skip caddy adapt checks (no caddy binary; set CADDY_BIN)\n'
fi

# --- Caddyfiles parse (needs a Docker daemon; opt-in: CADDY_VALIDATE=1) -----------------------
if [ "${CADDY_VALIDATE:-0}" = 1 ]; then
  caddy_image="${CADDY_IMAGE:-public.ecr.aws/docker/library/caddy:2.11-alpine}"
  # Pull with retries first (registry rate limits fail CI at random); docker run then never pulls.
  "$HERE/../../../scripts/ci/docker-pull-retry.sh" "$caddy_image" || t_fail "pull $caddy_image"
  for c in single-host subdomains-tunnel subdomains-https; do
    out="$(docker run --rm --pull never -e PUBLIC_HOST=x.ts.net -e DOMAIN=example.com -e ACME_EMAIL=a@example.com \
      -v "$HERE/../caddy:/etc/caddy:ro" "$caddy_image" \
      caddy validate --config "/etc/caddy/$c.Caddyfile" --adapter caddyfile 2>&1)"
    expect_has "Caddyfile $c is valid" "Valid configuration" "$out"
  done
  # HOST-FE-01: the same file with the frontend served (the image Caddy, not a downloaded binary).
  out="$(docker run --rm --pull never -e PUBLIC_HOST=x.ts.net -e FRONTEND_MODE=selfhost \
    -v "$HERE/../caddy:/etc/caddy:ro" "$caddy_image" \
    caddy validate --config /etc/caddy/single-host.Caddyfile --adapter caddyfile 2>&1)"
  expect_has "Caddyfile single-host with FRONTEND_MODE=selfhost is valid" "Valid configuration" "$out"
fi

# --- HOST-FE-01: FRONTEND_MODE=pages|selfhost (the kit serves the frontend on the same origin) ------------
base_env
"$SCRIPTS/gen-secrets.sh" >/dev/null 2>&1
fe() { # KEY=VAL... -> mode|origin|base|extra urls|pages url|ALLOWED_ORIGINS|APP_BASE_PATH|profiles
  (
    for kv in "$@"; do export "${kv?}"; done
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"
    load_config >/dev/null
    printf '%s|%s|%s|%s|%s|%s|%s|%s\n' "$FRONTEND_MODE" "$FRONTEND_ORIGIN" "$FRONTEND_BASE_PATH" "$FRONTEND_EXTRA_URLS" \
      "$FRONTEND_PAGES_URL" "$ALLOWED_ORIGINS" "${APP_BASE_PATH:-}" "$COMPOSE_PROFILES"
  ) 2>&1
}
SELF=https://legion-server.tailad4a36.ts.net
PAGES=https://manudubo.github.io
SELFHOST_ROOT="$(cd "$HERE/.." && pwd)"
expect_eq "FRONTEND_MODE defaults to pages: nothing about the frontend changes" \
  "pages|$PAGES|/tplan|||$PAGES||local-proxy" "$(fe)"
expect_eq "selfhost: the server is primary at /, the old Pages site stays registered and CORS-allowed" \
  "selfhost|$SELF||$PAGES/tplan/|$PAGES/tplan/|$SELF,$PAGES|/|local-proxy" "$(fe FRONTEND_MODE=selfhost)"
fe_child() { # same as fe, but the config is loaded twice: once here, once in a child that inherits the exports
  (
    for kv in "$@"; do export "${kv?}"; done
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"
    load_config >/dev/null
    bash -c '. "$1"; load_config >/dev/null
      printf "%s|%s|%s|%s|%s|%s|%s|%s\n" "$FRONTEND_MODE" "$FRONTEND_ORIGIN" "$FRONTEND_BASE_PATH" "$FRONTEND_EXTRA_URLS" \
        "$FRONTEND_PAGES_URL" "$ALLOWED_ORIGINS" "${APP_BASE_PATH:-}" "$COMPOSE_PROFILES"' _ "$SCRIPTS/lib/common.sh"
  ) 2>&1
}
expect_eq "a child script that inherits the derived values still keeps the old Pages site (update.sh -> keycloak-apply.sh)" \
  "selfhost|$SELF||$PAGES/tplan/|$PAGES/tplan/|$SELF,$PAGES|/|local-proxy" "$(fe_child FRONTEND_MODE=selfhost)"
fe_twice() { # same as fe, but load_config runs twice in the same shell
  (
    for kv in "$@"; do export "${kv?}"; done
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"
    load_config >/dev/null
    load_config >/dev/null
    printf '%s|%s|%s|%s|%s|%s|%s|%s\n' "$FRONTEND_MODE" "$FRONTEND_ORIGIN" "$FRONTEND_BASE_PATH" "$FRONTEND_EXTRA_URLS" \
      "$FRONTEND_PAGES_URL" "$ALLOWED_ORIGINS" "${APP_BASE_PATH:-}" "$COMPOSE_PROFILES"
  ) 2>&1
}
expect_eq "the same twice in one shell is idempotent" \
  "selfhost|$SELF||$PAGES/tplan/|$PAGES/tplan/|$SELF,$PAGES|/|local-proxy" "$(fe_twice FRONTEND_MODE=selfhost)"
expect_eq "selfhost + FRONTEND_PAGES_ALSO=false: only the server" \
  "selfhost|$SELF||||$SELF|/|local-proxy" "$(fe FRONTEND_MODE=selfhost FRONTEND_PAGES_ALSO=false)"
expect_eq "selfhost with FRONTEND_ORIGIN already the server: no duplicate extra" \
  "selfhost|$SELF||||$SELF|/|local-proxy" "$(fe FRONTEND_MODE=selfhost FRONTEND_ORIGIN=$SELF FRONTEND_BASE_PATH=/)"
expect_eq "selfhost uses a custom old Pages site from FRONTEND_ORIGIN / FRONTEND_BASE_PATH" \
  "selfhost|$SELF||https://u.github.io/site/|https://u.github.io/site/|$SELF,https://u.github.io|/|local-proxy" \
  "$(fe FRONTEND_MODE=selfhost FRONTEND_ORIGIN=https://u.github.io FRONTEND_BASE_PATH=/site)"
expect_eq "pages + FRONTEND_ORIGIN_EXTRA registers the server before the switch (served at /)" \
  "pages|$PAGES|/tplan|$SELF/||$PAGES,$SELF||local-proxy" "$(fe FRONTEND_ORIGIN_EXTRA=$SELF)"
expect_eq "extras: commas or spaces, paths kept, duplicates and the primary dropped, CORS origins listed once" \
  "pages|$PAGES|/tplan|$SELF/ https://b.example.org/app/||$PAGES,$SELF,https://b.example.org||local-proxy" \
  "$(fe "FRONTEND_ORIGIN_EXTRA=$SELF, https://b.example.org/app/ $SELF/ $PAGES/tplan/")"
expect_eq "an explicit ALLOWED_ORIGINS still wins" "https://only.example.org" \
  "$(fe FRONTEND_MODE=selfhost ALLOWED_ORIGINS=https://only.example.org | cut -d'|' -f6)"
for bad in 'https://*.example.org' 'https://*' 'http://box.example.org' 'https://Box.example.org' 'https://box.example.org/app' \
    'https://box.example.org/?x=1' 'https://box.example.org/#x' 'https://box.example.org/a/../b/' 'https://u:p@box.example.org' \
    'https://localhost' 'https://box' 'box.example.org' 'https://box.example.org/*' '*'; do
  out="$(fe "FRONTEND_ORIGIN_EXTRA=$bad")"
  expect_has "FRONTEND_ORIGIN_EXTRA '$bad' is refused" "FRONTEND_ORIGIN_EXTRA entry" "$out"
done
expect_has "one bad entry refuses the list" "FRONTEND_ORIGIN_EXTRA entry 'http://x.example.org'" "$(fe "FRONTEND_ORIGIN_EXTRA=$SELF http://x.example.org")"
expect_has "FRONTEND_MODE must be pages or selfhost" "FRONTEND_MODE must be pages or selfhost (got 'both')" "$(fe FRONTEND_MODE=both)"
expect_has "FRONTEND_PAGES_ALSO must be true or false" "FRONTEND_PAGES_ALSO must be true or false" "$(fe FRONTEND_MODE=selfhost FRONTEND_PAGES_ALSO=yes)"
expect_has "selfhost needs single-host (one origin)" "FRONTEND_MODE=selfhost needs HOST_MODE=single-host" \
  "$(fe FRONTEND_MODE=selfhost HOST_MODE=subdomains DOMAIN=example.com CLOUDFLARE_TUNNEL_TOKEN=t)"
expect_eq "subdomains + pages is untouched" "pages|$PAGES|/tplan|||$PAGES||local-proxy,cloudflared" \
  "$(fe HOST_MODE=subdomains DOMAIN=example.com CLOUDFLARE_TUNNEL_TOKEN=t)"

# Keycloak registration: the realm gets both sites, each with its own base path.
plan_json keycloak_realm.japan_trip=update
apply_stubbed FRONTEND_MODE=selfhost
expect_eq "keycloak-apply.sh in selfhost mode plans" 0 "$rc"
expect_eq "tfvars: the server is primary at / and Pages is an extra with its own base path" \
  "$SELF /|$PAGES/tplan/" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["app_origins"][0], d["app_base_path"] + "|" + ",".join(d["extra_app_urls"]))' "$tfvars")"
apply_stubbed FRONTEND_MODE=selfhost FRONTEND_PAGES_ALSO=false
expect_eq "tfvars: FRONTEND_PAGES_ALSO=false leaves no extra" "[]" \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["extra_app_urls"])' "$tfvars")"
apply_stubbed FRONTEND_ORIGIN_EXTRA="$SELF https://b.example.org/app/"
expect_eq "tfvars: pages mode + FRONTEND_ORIGIN_EXTRA keeps Pages primary and lists the extras" \
  "$PAGES /tplan/|$SELF/,https://b.example.org/app/" \
  "$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["app_origins"][0], d["app_base_path"] + "|" + ",".join(d["extra_app_urls"]))' "$tfvars")"
apply_stubbed
expect_eq "tfvars: default has no extra frontends (today's realm)" "[]" \
  "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["extra_app_urls"])' "$tfvars")"
apply_stubbed FRONTEND_ORIGIN_EXTRA=http://x.example.org
expect_eq "keycloak-apply.sh refuses an unsafe extra before contacting Terraform" 1 "$rc"
expect_has "  and says which setting" "FRONTEND_ORIGIN_EXTRA entry" "$out"

# compose / build / hooks, against a stub docker that records its arguments.
mkdir -p "$WORK/fbin"
cat > "$WORK/fbin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> "$DOCKER_LOG"
case "$1 $2" in
  "compose version") echo "Docker Compose version v2.0.0" ;;
esac
exit 0
EOF
chmod +x "$WORK/fbin/docker"
export DOCKER_LOG="$WORK/docker.log"
compose_args() { # KEY=VAL... -> the arguments `compose ps` runs docker with
  : > "$DOCKER_LOG"
  (
    for kv in "$@"; do export "${kv?}"; done
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"
    PATH="$WORK/fbin:$PATH"
    load_config >/dev/null
    compose ps
  ) >/dev/null 2>&1
  cat "$DOCKER_LOG"
}
expect_not_has() { case "$3" in *"$2"*) t_fail "$1" "unexpected '$2' in: $3" ;; *) t_ok "$1" ;; esac; }
expect_not_has "pages mode never reads docker-compose.frontend.yml" "docker-compose.frontend.yml" "$(compose_args)"
expect_has "selfhost mode adds docker-compose.frontend.yml after the base file" "docker-compose.prod.yml -f $SELFHOST_ROOT/docker-compose.frontend.yml ps" "$(compose_args FRONTEND_MODE=selfhost)"
# deploy.sh checks that its ports are free. The CI host may be the production server itself (the self-hosted runner),
# where 28080/28081 are taken by the real stack: these dry runs use ports of their own.
dry() { # script args... with extra env via DRY_ENV array; stub docker first in PATH
  out="$(env PATH="$WORK/fbin:$PATH" SELFHOST_ENV_FILE="$WORK/.env" "$@" 2>&1)"; rc=$?
}
base_env
"$SCRIPTS/gen-secrets.sh" >/dev/null 2>&1
printf 'NOMINATIM_CONTACT=me@example.com\nSMTP_HOST=smtp.gmail.com\nSMTP_USER=u@gmail.com\nSMTP_PASS=x\n' >> "$WORK/.env"
dry env PROXY_PORT=39180 KC_ADMIN_PORT=39181 "$SCRIPTS/deploy.sh" --dry-run --no-smoke
expect_eq "deploy.sh --dry-run (pages) runs" 0 "$rc"
expect_has "  builds the three images it always did" "build backend keycloak migrate" "$out"
expect_not_has "  and not the proxy" "migrate proxy" "$out"
expect_has "  says GitHub Pages serves the frontend" "Frontend: GitHub Pages" "$out"
dry env PROXY_PORT=39180 KC_ADMIN_PORT=39181 FRONTEND_MODE=selfhost "$SCRIPTS/deploy.sh" --dry-run --no-smoke
expect_eq "deploy.sh --dry-run (selfhost) runs" 0 "$rc"
expect_has "  also builds the proxy image (it carries the frontend)" "build backend keycloak migrate proxy" "$out"
expect_has "  says the kit serves the frontend" "Frontend: served here, https://legion-server.tailad4a36.ts.net/" "$out"
dry env PROXY_PORT=39180 KC_ADMIN_PORT=39181 FRONTEND_MODE=selfhost "$SCRIPTS/deploy.sh" --dry-run --no-build --no-smoke
expect_not_has "  --no-build builds nothing, frontend included" " build " "$out"
dry env FRONTEND_MODE=selfhost HOST_MODE=subdomains DOMAIN=example.com CLOUDFLARE_TUNNEL_TOKEN=t "$SCRIPTS/deploy.sh" --dry-run --no-smoke
expect_eq "deploy.sh refuses selfhost with subdomains" 1 "$rc"
expect_has "  and says why" "needs HOST_MODE=single-host" "$out"
deploy_txt="$(cat "$SCRIPTS/deploy.sh")"
# shellcheck disable=SC2016  # literal text of deploy.sh is what is checked
expect_has "deploy.sh checks the frontend through the proxy in selfhost mode" 'wait_for_ready "$PUBLIC_HOST" /index.html' "$deploy_txt"
# shellcheck disable=SC2016  # literal text of status.sh is what is checked
expect_has "status.sh reports the frontend" 'Frontend (FRONTEND_MODE=$FRONTEND_MODE)' "$(cat "$SCRIPTS/status.sh")"

# update.sh / deploy hooks: the frontend rides along with an update in selfhost mode only.
UF="$WORK/updfe"; mkdir -p "$UF/deploy/selfhost" "$UF/config"
cp -r "$HERE/../scripts" "$UF/deploy/selfhost/scripts"
cp "$HERE/../../../config/deploy-defaults.json" "$UF/config/"
for s in backup deploy keycloak-apply smoke; do
  # shellcheck disable=SC2016  # the stub script must keep its literal $UPD_LOG
  printf '#!/usr/bin/env bash\necho "%s $*" >> "$UPD_LOG"\nexit 0\n' "$s" > "$UF/deploy/selfhost/scripts/$s.sh"
done
: > "$WORK/upd.log"
out="$(env UPD_LOG="$WORK/upd.log" SELFHOST_ENV_FILE="$WORK/.env" FRONTEND_MODE=selfhost "$UF/deploy/selfhost/scripts/update.sh" --no-pull --no-smoke 2>&1)"; rc=$?
expect_eq "update.sh (selfhost) runs" 0 "$rc"
expect_has "  says the frontend is rebuilt from this checkout" "Frontend: FRONTEND_MODE=selfhost, rebuilt from this checkout" "$out"
expect_has "  and still goes through deploy.sh (which builds it)" "deploy --no-smoke" "$(cat "$WORK/upd.log")"
out="$(env UPD_LOG="$WORK/upd.log" SELFHOST_ENV_FILE="$WORK/.env" "$UF/deploy/selfhost/scripts/update.sh" --no-pull --no-smoke 2>&1)"
expect_not_has "update.sh (pages) says nothing about the frontend" "Frontend:" "$out"

# The build is the kit's: relative same-origin URLs, no secret, no host name, a context that excludes .env.
fe_files="$(cat "$HERE/../frontend/Dockerfile" "$HERE/../docker-compose.frontend.yml")"
expect_has "frontend build: base /" "VITE_BASE: /" "$fe_files"
expect_has "frontend build: same-origin API" "VITE_API_URL: /api" "$fe_files"
expect_has "frontend build: same-origin Keycloak" "VITE_KEYCLOAK_URL: /auth" "$fe_files"
expect_has "frontend build: the proxy stage carries the dist" "COPY --from=build --chown=root:root /app/frontend/dist /srv/frontend" "$fe_files"
if printf '%s' "$fe_files" | grep -iE 'PASSWORD|_SECRET|TOKEN|PUBLIC_HOST|\.ts\.net|github\.io' | grep -v '^\s*#' | grep -q .; then
  t_fail "frontend build files carry no secret or host name"
else
  t_ok "frontend build files carry no secret or host name"
fi
expect_has "frontend build context excludes everything but the sources (no .env)" "$(printf '*\n!package.json')" "$(cat "$HERE/../frontend/Dockerfile.dockerignore")"
expect_not_has "  and never re-includes an env file" "!.env" "$(cat "$HERE/../frontend/Dockerfile.dockerignore")"
cp "$WORK/.env.before-backup-tests" "$WORK/.env"

# Caddy: both modes adapt and validate (needs a caddy binary; the real behaviour: tests/frontend-static.test.sh).
caddy_bin="${CADDY_BIN:-$(command -v caddy || true)}"
if [ -n "$caddy_bin" ]; then
  mkdir -p "$WORK/caddyfe"
  cp "$HERE"/../caddy/*.caddy "$WORK/caddyfe/"
  sed "s#/etc/caddy/#$WORK/caddyfe/#g" "$HERE/../caddy/single-host.Caddyfile" > "$WORK/caddyfe/single-host.Caddyfile"
  out="$(PUBLIC_HOST=x.ts.net FRONTEND_MODE=selfhost "$caddy_bin" adapt --config "$WORK/caddyfe/single-host.Caddyfile" --adapter caddyfile 2>&1)"
  expect_has "Caddyfile single-host (selfhost) adapts and serves /srv/frontend" '"root":"/srv/frontend"' "$out"
  expect_has "  with file_server and no SPA fallback" '"handler":"file_server"' "$out"
  expect_not_has "  and no rewrite to index.html (no SPA fallback)" '"uri":"/index.html"' "$out"
  expect_has "  and still has the sign-up gate" "/internal/signup-gate" "$out"
  expect_has "  and the admin block" '"/auth/admin/*"' "$out"
  out="$(PUBLIC_HOST=x.ts.net FRONTEND_MODE=pages "$caddy_bin" adapt --config "$WORK/caddyfe/single-host.Caddyfile" --adapter caddyfile 2>&1)"
  expect_not_has "Caddyfile single-host (pages) serves no files" "file_server" "$out"
  out="$(PUBLIC_HOST=x.ts.net "$caddy_bin" adapt --config "$WORK/caddyfe/single-host.Caddyfile" --adapter caddyfile 2>&1)"
  expect_not_has "Caddyfile single-host (no FRONTEND_MODE) defaults to pages" "file_server" "$out"
else
  printf 'skip frontend caddy adapt checks (no caddy binary; set CADDY_BIN)\n'
fi
# Real Caddy against a fake dist and fake upstreams.
if [ -n "${caddy_bin:-}" ]; then
  out="$(CADDY_BIN="$caddy_bin" bash "$HERE/frontend-static.test.sh" 2>&1)"; rc=$?
  expect_eq "frontend-static.test.sh (real Caddy) passes" 0 "$rc"
  expect_has "  and ran its checks" " passed, 0 failed" "$out"
fi

# OBS-01: the access log carries no query string and truncated client addresses (real Caddy).
if [ -n "${caddy_bin:-}" ]; then
  out="$(CADDY_BIN="$caddy_bin" bash "$HERE/caddy-access-log.test.sh" 2>&1)"; rc=$?
  expect_eq "caddy-access-log.test.sh (real Caddy) passes" 0 "$rc"
  expect_has "  and ran its checks" " passed, 0 failed" "$out"
fi
# Without Caddy the rules are still pinned in the source, and the retention stays declared.
# shellcheck disable=SC2016  # the literal "$1" is Caddy's placeholder text in the snippet, not a shell expansion
expect_has "access_log drops the query string and the calendar feed token (EXPORT-02)" 'request>uri regexp ^(/api/calendar/)[^?]*(?:\?.*)?$|\?.* "$1"' "$snip"
expect_has "access_log truncates client addresses" "ipv4 24" "$snip"
expect_has "access_log drops Referer and X-Forwarded-For" "request>headers>Referer delete" "$snip"
# The planner agent's key header (backend/src/agent/flag.ts AI_KEY_HEADER) carries the person's own model key.
# Caddy names a logged header by Go's canonical form and the filter matches it case-sensitively, so the
# delete must use that form (X-Ai-Key): a filter spelled X-AI-Key matches nothing and logs the key.
ai_header="$(sed -n "s/^export const AI_KEY_HEADER = '\([^']*\)';.*/\1/p" "$HERE/../../../backend/src/agent/flag.ts")"
ai_canonical="$(awk -v h="$ai_header" 'BEGIN { n = split(tolower(h), p, "-"); o = ""; for (i = 1; i <= n; i++) o = o (i > 1 ? "-" : "") toupper(substr(p[i], 1, 1)) substr(p[i], 2); print o }')"
expect_eq "the agent key header name is read from flag.ts" "X-Ai-Key" "$ai_canonical"
expect_has "access_log drops the agent key header in Caddy's canonical form" "request>headers>${ai_canonical} delete" "$snip"
[ "$ai_header" = "$ai_canonical" ] || expect_eq "access_log never names the key header in a non-canonical form (it would match nothing)" 0 "$(grep -cF "headers>${ai_header} " <<<"$snip")"
expect_has "access_log drops the query and fragment of a Location header (Keycloak's OIDC code)" 'resp_headers>Location regexp "[?#].*" ""' "$snip"
case "$snip" in *"output file"*) t_fail "access_log stays on stdout (retention is Docker's json-file)" ;; *) t_ok "access_log stays on stdout (retention is Docker's json-file)" ;; esac
case "$(sed -n '/^x-proxy:/,/^services:/p' "$HERE/../docker-compose.prod.yml")" in
  *"<<: *hardening"*) t_ok "the proxy service inherits the json-file log rotation (x-hardening -> x-logging)" ;;
  *) t_fail "the proxy service inherits the json-file log rotation (x-hardening -> x-logging)" ;;
esac

# --- OWNER-ADMIN-02: KC_ADMIN_VIA_TAILSCALE / KC_ADMIN_TAILSCALE_LOGIN ---------------------------------
kcadm_vars() { # KEY=VAL... -> "<gate state>|<login>|<KC_HOSTNAME_ADMIN_URL>" or the error text
  (
    for kv in "$@"; do export "${kv?}"; done
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"
    ( load_config ) >/dev/null 2>"$WORK/kcadm.err" || { cat "$WORK/kcadm.err"; exit 1; }
    load_config >/dev/null 2>&1
    printf '%s|%s|%s' "$KC_ADMIN_GATE_STATE" "${KC_ADMIN_TAILSCALE_LOGIN:-}" "$KC_HOSTNAME_ADMIN_URL"
  ) 2>&1
}
base_env
# A3: with the gate on, hostname-admin is the tailnet-only listener (public name, tailnet port), never the public URL.
KCU=https://legion-server.tailad4a36.ts.net:9443/auth
expect_eq "admin gate: default (variable unset) is ON but without a login it is closed, no abort" "no-login||http://localhost:28081/auth" "$(kcadm_vars)"
expect_eq "admin gate: empty variable is the same as unset" "no-login||http://localhost:28081/auth" "$(kcadm_vars KC_ADMIN_VIA_TAILSCALE=)"
expect_eq "admin gate: explicit true without a login is closed too (no abort)" "no-login||http://localhost:28081/auth" "$(kcadm_vars KC_ADMIN_VIA_TAILSCALE=true)"
expect_eq "admin gate: explicit false is OFF" "off||http://localhost:28081/auth" "$(kcadm_vars KC_ADMIN_VIA_TAILSCALE=false)"
expect_eq "admin gate: KC_ADMIN_PORT follows into the closed URL" "no-login||http://localhost:39000/auth" "$(kcadm_vars KC_ADMIN_PORT=39000)"
expect_eq "admin gate: a login with the variable unset turns it ON (hostname-admin = tailnet listener)" "on|me@example.com|$KCU" "$(kcadm_vars KC_ADMIN_TAILSCALE_LOGIN=me@example.com)"
expect_eq "admin gate: explicit true + login is ON" "on|me@example.com|$KCU" "$(kcadm_vars KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=me@example.com)"
expect_eq "admin gate: several logins, a name@provider login" "on|me@example.com,you+x@provider|$KCU" \
  "$(kcadm_vars KC_ADMIN_TAILSCALE_LOGIN=me@example.com,you+x@provider)"
expect_eq "admin gate: KC_ADMIN_TAILNET_PORT follows into hostname-admin" "on|me@example.com|https://legion-server.tailad4a36.ts.net:9444/auth" \
  "$(kcadm_vars KC_ADMIN_TAILSCALE_LOGIN=me@example.com KC_ADMIN_TAILNET_PORT=9444)"
for fp in 443 8443 10000; do
  expect_has "admin gate: KC_ADMIN_TAILNET_PORT=$fp (a Funnel port) is refused" "a port Tailscale Funnel can open" \
    "$(kcadm_vars KC_ADMIN_TAILSCALE_LOGIN=me@example.com KC_ADMIN_TAILNET_PORT=$fp)"
done
expect_has "admin gate: a non-numeric KC_ADMIN_TAILNET_PORT is refused" "is not a TCP port" \
  "$(kcadm_vars KC_ADMIN_TAILSCALE_LOGIN=me@example.com KC_ADMIN_TAILNET_PORT=94x3)"
expect_has "admin gate: a non-numeric KC_ADMIN_PROXY_PORT is refused" "KC_ADMIN_PROXY_PORT '2808x' is not a TCP port" \
  "$(kcadm_vars KC_ADMIN_PROXY_PORT=2808x)"
# A3: deploy.sh's port check knows the tailnet admin listener and refuses one port for two settings.
ports_check() { # KEY=VAL... -> planned ports on one line, then check_port_conflicts output and status
  (
    for kv in "$@"; do export "${kv?}"; done
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"
    # shellcheck source=SCRIPTDIR/../scripts/lib/checks.sh
    . "$SCRIPTS/lib/checks.sh"
    # Stubs for the host probes (called by check_port_conflicts): nothing is listening, nothing is ours yet.
    # shellcheck disable=SC2317
    our_published_ports() { :; }; port_in_use() { return 1; }; listening_ports() { :; }
    load_config >/dev/null 2>&1
    printf 'planned:%s\n' "$(planned_host_ports | tr '\n' ' ')"
    check_port_conflicts && echo "ports ok" || echo "ports refused"
  ) 2>&1
}
expect_has "port check: single-host plans the tailnet admin listener port" "planned:28081 28080 28082 " "$(ports_check)"
expect_has "port check: distinct ports pass" "ports ok" "$(ports_check)"
expect_has "port check: KC_ADMIN_PROXY_PORT equal to PROXY_PORT is refused" "ports refused" "$(ports_check KC_ADMIN_PROXY_PORT=28080)"
expect_has "  and says which port" "Port(s) 28080 planned twice" "$(ports_check KC_ADMIN_PROXY_PORT=28080)"
expect_has "admin gate: a login with false is OFF and says so" "off|me@example.com|http://localhost:28081/auth" \
  "$(kcadm_vars KC_ADMIN_VIA_TAILSCALE=false KC_ADMIN_TAILSCALE_LOGIN=me@example.com)"
expect_has "admin gate: ...with a warning" "KC_ADMIN_TAILSCALE_LOGIN is set but KC_ADMIN_VIA_TAILSCALE=false" \
  "$(KC_ADMIN_VIA_TAILSCALE=false KC_ADMIN_TAILSCALE_LOGIN=me@example.com bash -c '. "$1/lib/common.sh"; load_config' _ "$SCRIPTS" 2>&1)"
expect_has "admin gate: not true/false is refused" "must be true or false" "$(kcadm_vars KC_ADMIN_VIA_TAILSCALE=yes KC_ADMIN_TAILSCALE_LOGIN=me@example.com)"
sub=(HOST_MODE=subdomains DOMAIN=example.com CLOUDFLARE_TUNNEL_TOKEN=t)
expect_eq "admin gate: HOST_MODE=subdomains degrades to unsupported (no abort), even with a login" "unsupported|me@example.com|http://localhost:28081/auth" \
  "$(kcadm_vars "${sub[@]}" KC_ADMIN_TAILSCALE_LOGIN=me@example.com)"
expect_eq "admin gate: subdomains with the default variable" "unsupported||http://localhost:28081/auth" "$(kcadm_vars "${sub[@]}")"
expect_eq "admin gate: subdomains + explicit false is plain OFF" "off||http://localhost:28081/auth" "$(kcadm_vars "${sub[@]}" KC_ADMIN_VIA_TAILSCALE=false)"
warns() { # state -> the warning text kc_admin_gate_warnings prints
  KC_ADMIN_GATE_STATE="$1" bash -c '. "$1/lib/common.sh"; kc_admin_gate_warnings' _ "$SCRIPTS" 2>&1
}
expect_has "warning for a missing login says the console stays closed and what to set" "KC_ADMIN_TAILSCALE_LOGIN is empty: the console stays CLOSED for everyone" "$(warns no-login)"
expect_has "warning for an unsupported host mode" "needs HOST_MODE=single-host with INGRESS=funnel" "$(warns unsupported)"
expect_eq "no warning when on or off" "" "$(warns on)$(warns off)"
# shellcheck disable=SC2016  # literal Caddy/shell text on purpose
bad_logins=(
  'me example@x.com' 'me@example.com me2@example.com' 'me@example.com, me2@example.com' 'me@example.com,,me2@example.com' ',me@example.com' 'me@example.com,'
  'noat' '@example.com' 'me@' 'me@exa mple.com' 'me@example.com}' 'me@example.com
}
respond 200' '"me@example.com"' "'me@example.com'" 'me@example.com#x' 'me@example.com{$PUBLIC_HOST}' '{env.X}@x.com' '*@example.com' 'a\@b.com' 'me@example.com;rm' 'me@ex$(id).com' 'a|b@x.com' 'a(b)@x.com'
)
for bl in "${bad_logins[@]}"; do
  out="$(kcadm_vars "KC_ADMIN_TAILSCALE_LOGIN=$bl")"
  case "$out" in *"KC_ADMIN_TAILSCALE_LOGIN"*) t_ok "admin via tailnet: refuses login '$(printf %s "$bl" | tr '\n' ' ')'" ;; *) t_fail "admin via tailnet: refuses login '$bl'" "$out" ;; esac
done
# The generated Caddy fragment.
kcadm_vars >/dev/null
gate="$(cat "$KC_ADMIN_GATE_DIR/kc-admin.caddy")"
expect_has "caddy gate closed (no login): a comment only" "admin gate no-login" "$gate"
case "$gate" in *"@kc_admin_tailnet"*|*handle*) t_fail "caddy gate closed: no matcher or handle" "$gate" ;; *) t_ok "caddy gate closed: no matcher or handle" ;; esac
kcadm_vars KC_ADMIN_VIA_TAILSCALE=false >/dev/null
expect_has "caddy gate OFF: a comment only" "admin gate off" "$(cat "$KC_ADMIN_GATE_DIR/kc-admin.caddy")"
kcadm_vars "${sub[@]}" >/dev/null
expect_has "caddy gate unsupported mode: a comment only" "admin gate unsupported" "$(cat "$KC_ADMIN_GATE_DIR/kc-admin.caddy")"
kcadm_vars >/dev/null
gate_hash() { bash -c '. "$1/lib/common.sh"; load_config >/dev/null 2>&1; printf %s "$KC_ADMIN_GATE_HASH"' _ "$SCRIPTS"; }
hash_off="$(gate_hash)"
kcadm_vars KC_ADMIN_TAILSCALE_LOGIN=me@example.com,you+x@provider >/dev/null
gate="$(cat "$KC_ADMIN_GATE_DIR/kc-admin.caddy")"
expect_has "caddy gate ON: header match on the first login" $'\theader Tailscale-User-Login me@example.com' "$gate"
expect_has "caddy gate ON: header match on the second login" $'\theader Tailscale-User-Login you+x@provider' "$gate"
expect_has "caddy gate ON: the admin paths plus the console's static resources" $'\tpath /auth/admin /auth/admin/* /auth/realms/master /auth/realms/master/* /auth/resources/*' "$gate"
# shellcheck disable=SC2016  # literal Caddy placeholder
expect_eq "caddy gate ON: one handle per login, each proxying to Keycloak with the tailnet port" 2 "$(grep -c '^	import keycloak_admin_proxy {\$PUBLIC_HOST} {\$KC_ADMIN_TAILNET_PORT:9443}$' <<<"$gate")"
hash_on="$(KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=me@example.com,you+x@provider gate_hash)"
[ -n "$hash_on" ] && [ "$hash_on" != "$hash_off" ] && t_ok "KC_ADMIN_GATE_HASH changes with the gate (recreates the proxy container)" || t_fail "KC_ADMIN_GATE_HASH changes with the gate" "$hash_off / $hash_on"
kcadm_vars >/dev/null
expect_has "caddy gate: back to closed rewrites the file" "admin gate no-login" "$(cat "$KC_ADMIN_GATE_DIR/kc-admin.caddy")"
# Wiring in the static files.
snip="$(cat "$HERE/../caddy/snippets.caddy")"
# A3 (updated: these checks used to pin the generated gate INSIDE keycloak_routes, the public site).
expect_eq "snippets.caddy imports the generated gate exactly once" 1 "$(grep -c 'import /etc/caddy/generated/\*.caddy' <<<"$snip")"
kc_routes="$(awk '/^\(keycloak_routes\)/{p=1} p{print} p&&/^}/{exit}' <<<"$snip")"
case "$kc_routes" in *"generated"*) t_fail "snippets.caddy: keycloak_routes (the public site) never imports the generated gate" ;; *) t_ok "snippets.caddy: keycloak_routes (the public site) never imports the generated gate" ;; esac
kc_tailnet="$(awk '/^\(kc_admin_tailnet\)/{p=1} p{print} p&&/^}/{exit}' <<<"$snip")"
case "${kc_tailnet%%respond*}" in *"import /etc/caddy/generated/*.caddy"*) t_ok "snippets.caddy: kc_admin_tailnet imports the gate before its 404" ;; *) t_fail "snippets.caddy: kc_admin_tailnet imports the gate before its 404" "$kc_tailnet" ;; esac
sh_file="$(cat "$HERE/../caddy/single-host.Caddyfile")"
expect_eq "single-host.Caddyfile: kc_admin_tailnet is imported once, by the :8081 site" 1 "$(grep -c 'import kc_admin_tailnet' <<<"$sh_file")"
site80="$(awk '/^:80 \{/{p=1} p{print} p&&/^}/{exit}' <<<"$sh_file")"
case "$site80" in *kc_admin_tailnet*) t_fail "single-host.Caddyfile: the public :80 site does not import kc_admin_tailnet" ;; *) t_ok "single-host.Caddyfile: the public :80 site does not import kc_admin_tailnet" ;; esac
expect_has "single-host.Caddyfile: the :8081 site imports kc_admin_tailnet" "import kc_admin_tailnet" "$(awk '/^:8081 \{/{p=1} p{print} p&&/^}/{exit}' <<<"$sh_file")"
for f in subdomains-https subdomains-tunnel; do
  case "$(cat "$HERE/../caddy/$f.Caddyfile")" in *kc_admin_tailnet*|*generated*) t_fail "$f.Caddyfile: no admin gate" ;; *) t_ok "$f.Caddyfile: no admin gate" ;; esac
done
# A3 regression, static (runs without a caddy binary): nothing on a public site can serve the admin paths,
# whatever header a request carries. The live checks with a real Caddy are below and in frontend-static.test.sh.
adm_handle="$(awk '/^\thandle @kc_admin \{/{p=1} p{print} p&&/^\t\}/{exit}' <<<"$kc_routes")"
expect_eq "A3: keycloak_routes answers the admin paths with a bare 404 and nothing else" \
  $'\thandle @kc_admin {\n\t\trespond "Not found" 404\n\t}' "$adm_handle"
expect_has "A3: keycloak_routes refuses JAX-RS matrix parameters under /auth (/auth/admin;x/)" \
  $'@kc_matrix {\n\t\tpath /auth/*\n\t\tpath_regexp kc_matrix ;\n\t}\n\thandle @kc_matrix {\n\t\trespond "Not found" 404\n\t}' "$kc_routes"
expect_eq "A3: the public @kc_admin matcher is a path matcher only (no header exception)" \
  "@kc_admin path /auth/admin /auth/admin/* /auth/realms/master /auth/realms/master/*" "$(grep -E '^\s*@kc_admin\b' <<<"$kc_routes" | sed 's/^[[:space:]]*//')"
for f in snippets.caddy single-host.Caddyfile subdomains-https.Caddyfile subdomains-tunnel.Caddyfile frontend-pages.caddy frontend-selfhost.caddy; do
  stray="$(grep -n 'Tailscale-User-Login' "$HERE/../caddy/$f" | grep -vE '^[0-9]+:[[:space:]]*#|header_up -Tailscale-User-Login$|request>headers>Tailscale-User-Login delete$' || true)"
  [ -z "$stray" ] && t_ok "A3: $f reads Tailscale-User-Login nowhere (it only deletes it)" || t_fail "A3: $f reads Tailscale-User-Login nowhere (it only deletes it)" "$stray"
done
for f in single-host subdomains-https subdomains-tunnel; do
  # Every site block but the tailnet-only :8081 one is public.
  pub="$(awk '/^[^#[:space:](].*\{$/ && $0 != "{" {site=$0} site!="" && site!=":8081 {" {print} /^}$/{site=""}' "$HERE/../caddy/$f.Caddyfile")"
  case "$pub" in *_routes*) ;; *) t_fail "A3: the public sites of $f.Caddyfile were found (test parser)" "$pub" ;; esac
  case "$pub" in *kc_admin_tailnet*|*keycloak_admin_proxy*|*generated*) t_fail "A3: no public site of $f.Caddyfile imports the admin gate or the admin upstream" "$pub" ;;
    *) t_ok "A3: no public site of $f.Caddyfile imports the admin gate or the admin upstream" ;; esac
done
site8081="$(awk '/^:8081 \{/{p=1} p{print} p&&/^}/{exit}' <<<"$sh_file")"
expect_eq "A3: the :8081 site imports only the log, the header hiding and the tailnet gate" \
  "import access_log|import hide_server|import kc_admin_tailnet" "$(grep -E '^\s*import ' <<<"$site8081" | sed 's/^[[:space:]]*//' | paste -sd'|' -)"
expect_eq "A3: keycloak_admin_proxy is only defined in snippets.caddy, never imported there" 0 "$(grep -c 'import keycloak_admin_proxy' <<<"$snip")"
gate_on_txt="$(KC_ADMIN_GATE_STATE=on KC_ADMIN_TAILSCALE_LOGIN=me@example.com bash -c '. "$1/lib/common.sh" && kc_admin_gate_content' _ "$SCRIPTS")"
case "$gate_on_txt" in *"import keycloak_proxy "*) t_fail "A3: the generated gate uses the admin upstream, not the public one" "$gate_on_txt" ;;
  *) t_ok "A3: the generated gate uses the admin upstream, not the public one" ;; esac
grep -A6 '^  proxy-public:' "$HERE/../docker-compose.prod.yml" | grep -q '8081' \
  && t_fail "A3: proxy-public (0.0.0.0:80/443) never publishes the admin listener" \
  || t_ok "A3: proxy-public (0.0.0.0:80/443) never publishes the admin listener"
expect_eq "A3: every published :8081 is bound to 127.0.0.1" "" "$(grep -E ':8081"' "$HERE/../docker-compose.prod.yml" | grep -v '"127.0.0.1:' || true)"
expect_eq "snippets.caddy: identity headers are stripped on the backend, Keycloak and admin proxies" 3 "$(grep -c '^\s*import strip_tailscale_headers' "$HERE/../caddy/snippets.caddy")"
for hname in User-Login User-Name User-Profile-Pic Headers-Info; do
  expect_has "snippets.caddy strips Tailscale-$hname" "header_up -Tailscale-$hname" "$snip"
done
compose_text="$(cat "$HERE/../docker-compose.prod.yml")"
# shellcheck disable=SC2016  # literal compose text
expect_has "compose: KC_HOSTNAME_ADMIN comes from KC_HOSTNAME_ADMIN_URL" 'KC_HOSTNAME_ADMIN: ${KC_HOSTNAME_ADMIN_URL:?run via scripts/compose.sh}' "$compose_text"
# shellcheck disable=SC2016
expect_has "compose: the proxy environment carries the gate hash (recreate on change)" 'KC_ADMIN_GATE_HASH: ${KC_ADMIN_GATE_HASH:-}' "$compose_text"
envex="$(cat "$HERE/../.env.example")"
expect_eq ".env.example: KC_ADMIN_VIA_TAILSCALE=true (the default) is written out" 1 "$(grep -c '^KC_ADMIN_VIA_TAILSCALE=true$' <<<"$envex")"
expect_has ".env.example documents unset = true and the closed fallback" "ON BY DEFAULT: unset or empty means true" "$envex"
expect_eq ".env.example: KC_ADMIN_TAILSCALE_LOGIN is empty by default" 1 "$(grep -c '^KC_ADMIN_TAILSCALE_LOGIN=$' <<<"$envex")"
expect_has "deploy.sh reports the tailnet console setting" "Admin console from the tailnet" "$(cat "$SCRIPTS/deploy.sh")"
expect_has "deploy.sh warns for no-login/unsupported" "kc_admin_gate_warnings" "$(cat "$SCRIPTS/deploy.sh")"
expect_has "status.sh warns for no-login/unsupported" "kc_admin_gate_warnings" "$(cat "$SCRIPTS/status.sh")"
expect_has "status.sh (gate on) checks the public proxy refuses the owner's identity (A3)" "404 for the admin console even with the owner's identity" "$(cat "$SCRIPTS/status.sh")"
if docker compose version >/dev/null 2>&1; then
  for on in false true; do
    kcenv="$(
      # shellcheck disable=SC2031  # subshell-local on purpose
      export KC_ADMIN_VIA_TAILSCALE=$on KC_ADMIN_TAILSCALE_LOGIN=me@example.com APP_DB_PASSWORD=x KC_DB_PASSWORD=x POSTGRES_SUPERUSER_PASSWORD=x KC_ADMIN_PASSWORD=x OTP_SECRET=x
      # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
      . "$SCRIPTS/lib/common.sh"; load_config >/dev/null 2>&1
      compose config --format json | python3 -c '
import json, sys
c = json.load(sys.stdin)["services"]
print(c["keycloak"]["environment"]["KC_HOSTNAME_ADMIN"], bool(c["proxy"]["environment"]["KC_ADMIN_GATE_HASH"]))')"
    if [ "$on" = true ]; then expect_eq "compose config ON: KC_HOSTNAME_ADMIN is the tailnet listener URL" "$KCU True" "$kcenv"
    else expect_eq "compose config OFF: KC_HOSTNAME_ADMIN is the loopback URL" "http://localhost:28081/auth True" "$kcenv"; fi
  done
fi
# With a caddy binary: the real snippets adapt in both modes and the gate behaves (needs no Docker).
if [ -n "$(command -v "${CADDY_BIN:-caddy}" 2>/dev/null)" ] && command -v python3 >/dev/null; then
  cb="$(command -v "${CADDY_BIN:-caddy}")"
  CG="$WORK/caddygate"; mkdir -p "$CG/gen"
  cat > "$CG/echo.py" <<'PY'
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
name = sys.argv[2]
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        body = ("%s %s tsl=%s tsn=%s xfh=%s xfp=%s\n" % (name, self.path, self.headers.get("Tailscale-User-Login"), self.headers.get("Tailscale-User-Name"),
                 self.headers.get("X-Forwarded-Host"), self.headers.get("X-Forwarded-Port"))).encode()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
s = ThreadingHTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1], "w").write(str(s.server_port)); s.serve_forever()
PY
  python3 -I "$CG/echo.py" "$CG/kc.port" keycloak & kc_pid=$!
  python3 -I "$CG/echo.py" "$CG/be.port" backend & be_pid=$!
  for _ in $(seq 50); do [ -s "$CG/kc.port" ] && [ -s "$CG/be.port" ] && break; sleep 0.1; done
  KCP="$(cat "$CG/kc.port")"; BEP="$(cat "$CG/be.port")"
  # Ports for the public site and the tailnet admin listener from the kernel, not KCP+1/+2 (a port next to an
  # ephemeral one may already be taken by another process, and then the probes talk to it).
  cg_port() { python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
  LP="$(cg_port)"; AP="$(cg_port)"; [ "$AP" != "$LP" ] || AP="$(cg_port)"
  caddy_pid=""
  cu() { curl -s -o "$CG/body" -w '%{http_code}' --max-time 5 "$@"; }
  for mode in off on; do
    [ -z "$caddy_pid" ] || { kill "$caddy_pid" 2>/dev/null; wait "$caddy_pid" 2>/dev/null; }
    if [ "$mode" = on ]; then
      KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=me@example.com,you+x@provider KC_ADMIN_GATE_DIR="$CG/gen" \
        bash -c '. "$1/lib/common.sh"; load_config >/dev/null 2>&1' _ "$SCRIPTS"
    else
      KC_ADMIN_GATE_DIR="$CG/gen" bash -c '. "$1/lib/common.sh"; load_config >/dev/null 2>&1' _ "$SCRIPTS"
    fi
    sed -e "s#/etc/caddy/generated#$CG/gen#" -e "s#keycloak:8080#127.0.0.1:$KCP#" -e "s#backend:8787#127.0.0.1:$BEP#g" "$HERE/../caddy/snippets.caddy" > "$CG/snippets.caddy"
    cp "$HERE/../caddy/frontend-pages.caddy" "$CG/frontend-pages.caddy"
    sed -e "s#/etc/caddy/snippets.caddy#$CG/snippets.caddy#" -e "s#/etc/caddy/frontend-#$CG/frontend-#" -e "s#^:80 {#:$LP {#" -e "s#^:8081 {#:$AP {#" "$HERE/../caddy/single-host.Caddyfile" > "$CG/Caddyfile"
    PUBLIC_HOST=x.ts.net "$cb" adapt --config "$CG/Caddyfile" --adapter caddyfile >/dev/null 2>"$CG/adapt.err" \
      && t_ok "caddy adapt ($mode): snippets + generated gate parse" || t_fail "caddy adapt ($mode)" "$(head -3 "$CG/adapt.err")"
    PUBLIC_HOST=x.ts.net "$cb" run --config "$CG/Caddyfile" --adapter caddyfile >"$CG/caddy.log" 2>&1 & caddy_pid=$!
    for _ in $(seq 50); do curl -s -o /dev/null "http://127.0.0.1:$LP/x" && break; sleep 0.2; done
    P="http://127.0.0.1:$LP"; A="http://127.0.0.1:$AP"
    # A3 (updated: "caddy ON: owner header on /auth/admin/ = 200" on the PUBLIC site pinned the old
    # header exception). The public site is 404 for the admin paths in both modes, header or not.
    expect_eq "caddy $mode: public /auth/admin/ no header = 404" 404 "$(cu "$P/auth/admin/")"
    expect_eq "caddy $mode: public /auth/admin/ WITH the owner header = 404" 404 "$(cu -H 'Tailscale-User-Login: me@example.com' "$P/auth/admin/")"
    expect_eq "caddy $mode: public master realm WITH the owner header = 404" 404 "$(cu -H 'Tailscale-User-Login: me@example.com' "$P/auth/realms/master/protocol/openid-connect/3p-cookies/step1.html")"
    expect_eq "caddy $mode: public admin API WITH the owner header = 404" 404 "$(cu -H 'Tailscale-User-Login: me@example.com' "$P/auth/admin/realms/japan-trip/users")"
    expect_eq "caddy $mode: public admin console behind a matrix parameter WITH the owner header = 404" 404 "$(cu --path-as-is -H 'Tailscale-User-Login: me@example.com' "$P/auth/admin;x/master/console/")"
    expect_eq "caddy $mode: tailnet listener, a non-admin path = 404" 404 "$(cu -H 'Tailscale-User-Login: me@example.com' "$A/auth/realms/japan-trip/.well-known/openid-configuration")"
    expect_eq "caddy $mode: tailnet listener, anything else = 404" 404 "$(cu -H 'Tailscale-User-Login: me@example.com' "$A/api/health")"
    if [ "$mode" = off ]; then
      expect_eq "caddy OFF: tailnet listener /auth/admin/ no header = 404" 404 "$(cu "$A/auth/admin/")"
      expect_eq "caddy OFF: tailnet listener /auth/admin/ WITH the owner header = still 404" 404 "$(cu -H 'Tailscale-User-Login: me@example.com' "$A/auth/admin/")"
      expect_eq "caddy OFF: tailnet listener master realm with the header = 404" 404 "$(cu -H 'Tailscale-User-Login: me@example.com' "$A/auth/realms/master/protocol/openid-connect/3p-cookies/step1.html")"
    else
      expect_eq "caddy ON: tailnet listener /auth/admin/ no header = 404" 404 "$(cu "$A/auth/admin/")"
      expect_eq "caddy ON: tailnet listener master realm no header = 404" 404 "$(cu "$A/auth/realms/master/protocol/openid-connect/3p-cookies/step1.html")"
      expect_eq "caddy ON: tailnet listener, another login = 404" 404 "$(cu -H 'Tailscale-User-Login: evil@example.com' "$A/auth/admin/")"
      expect_eq "caddy ON: tailnet listener, an extension of the login = 404" 404 "$(cu -H 'Tailscale-User-Login: me@example.com.evil' "$A/auth/admin/master/console/")"
      expect_eq "caddy ON: tailnet listener, owner header on /auth/admin/ = 200" 200 "$(cu -H 'Tailscale-User-Login: me@example.com' "$A/auth/admin/")"
      expect_has "caddy ON: Keycloak never sees the identity header" "tsl=None" "$(cat "$CG/body")"
      expect_has "caddy ON: Keycloak sees the public name and the tailnet port (hostname-admin)" "xfh=x.ts.net xfp=9443" "$(cat "$CG/body")"
      expect_eq "caddy ON: tailnet listener, owner header on the master realm = 200" 200 "$(cu -H 'Tailscale-User-Login: me@example.com' "$A/auth/realms/master/protocol/openid-connect/3p-cookies/step1.html")"
      expect_eq "caddy ON: tailnet listener, owner header on the console resources = 200" 200 "$(cu -H 'Tailscale-User-Login: me@example.com' "$A/auth/resources/v1/admin/keycloak.v2/x.js")"
      expect_eq "caddy ON: tailnet listener, the second owner login = 200" 200 "$(cu -H 'Tailscale-User-Login: you+x@provider' "$A/auth/admin/")"
    fi
    expect_eq "caddy $mode: the japan-trip realm is still public" 200 "$(cu "$P/auth/realms/japan-trip/.well-known/openid-configuration")"
    cu -H 'Tailscale-User-Login: me@example.com' -H 'Tailscale-User-Name: Me' "$P/auth/realms/japan-trip/x" >/dev/null
    expect_has "caddy $mode: Keycloak does not receive a client-sent identity header" "tsl=None tsn=None" "$(cat "$CG/body")"
    cu -H 'Tailscale-User-Login: me@example.com' -H 'Tailscale-User-Name: Me' "$P/api/health" >/dev/null
    expect_has "caddy $mode: the backend does not receive it either" "backend /api/health tsl=None tsn=None" "$(cat "$CG/body")"
    expect_eq "caddy $mode: anything else is 404" 404 "$(cu "$P/other")"
  done
  kill "$caddy_pid" "$kc_pid" "$be_pid" 2>/dev/null; wait "$caddy_pid" "$kc_pid" "$be_pid" 2>/dev/null
else
  printf 'skip caddy gate behaviour checks (no caddy binary; set CADDY_BIN)\n'
fi

# --- smoke.sh against a fake stack (a local HTTP server plays API, Keycloak and Pages; no network) -------
REPO="$(cd "$HERE/../../.." && pwd)"
SM="$WORK/smoke"; mkdir -p "$SM/bin"
: > "$SM/flags"; rm -f "$SM/port"
python3 -I "$HERE/smoke-fake-server.py" "$SM/port" "$SM/flags" "$REPO" &
smoke_srv=$!
trap 'kill "$smoke_srv" 2>/dev/null; rm -rf "$WORK"' EXIT
for _ in $(seq 50); do [ -s "$SM/port" ] && break; sleep 0.1; done
SP="$(cat "$SM/port" 2>/dev/null || echo 1)"
# A curl shim records every command line, so the tests can prove that no secret is on argv
# and that every call has a timeout. Real curl does the work.
real_curl="$(command -v curl)"
cat > "$SM/bin/curl" <<SHIM
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$SM/curl.log"
exec "$real_curl" "\$@"
SHIM
chmod +x "$SM/bin/curl"
printf 'HOST_MODE=single-host\nPUBLIC_HOST=smoke.example.test\nKC_ADMIN_VIA_TAILSCALE=false\n' > "$SM/env"; chmod 600 "$SM/env"
# smoke FLAGS... -- [VAR=value...]: runs smoke.sh (full mode, step 6 on) with the given fake-server flags.
smoke() {
  : > "$SM/flags"; : > "$SM/curl.log"
  while [ $# -gt 0 ] && [ "$1" != -- ]; do printf '%s\n' "$1" >> "$SM/flags"; shift; done
  [ "${1:-}" != -- ] || shift
  out="$(env SELFHOST_ENV_FILE="$SM/env" PATH="$SM/bin:$PATH" SMOKE_PUBLIC_BASE="http://127.0.0.1:$SP" FRONTEND_ORIGIN="http://127.0.0.1:$SP" \
    PROXY_PORT="$SP" KC_ADMIN_PROXY_PORT="$SP" SMOKE_TIMEOUT=5 SMOKE_RETRY_WAIT=0 SMOKE_USERNAME=smoke@example.test SMOKE_PASSWORD=Sup3r-S3cret-PW "$@" "$SCRIPTS/smoke.sh" 2>&1)"; rc=$?
}
smoke_fails() { # name flag expected-text [VAR=value...]
  local name="$1" flag="$2" want="$3"; shift 3
  smoke "$flag" -- "$@"
  expect_eq "smoke: $name exits 1" 1 "$rc"
  expect_has "  names the problem" "$want" "$out"
  expect_has "  and prints a fix hint" "fix: " "$out"
}
smoke --
expect_eq "smoke: healthy stack passes (exit 0)" 0 "$rc"
expect_has "  every redirect page of keycloak.ts is checked" "login page served for 5 of 5 redirect pages: dashboard.html profile.html index.html trip.html trip-edit.html" "$out"
expect_has "  unregistered redirect_uris are refused" "unregistered redirect_uri refused: evil.example" "$out"
expect_has "  language follows Accept-Language" "Accept-Language es -> 'Iniciá sesión', no header -> 'Sign in'" "$out"
expect_has "  sign-up state is reported" "sign-up is closed" "$out"
expect_has "  step 6 ran: login, API, refresh, logout" "logout: 204, the refresh token is dead afterwards" "$out"
expect_has "  ends with the passed line" "Smoke test passed: 22 checks, 0 warning(s)." "$out"
for secret in Sup3r-S3cret-PW FAKE-ACCESS FAKE-REFRESH FAKECODE; do
  case "$out" in *"$secret"*) t_fail "smoke: output never shows $secret" ;; *) t_ok "smoke: output never shows $secret" ;; esac
  if grep -q "$secret" "$SM/curl.log"; then t_fail "smoke: $secret never on a curl command line"; else t_ok "smoke: $secret never on a curl command line"; fi
done
expect_eq "smoke: every curl call has --max-time" 0 "$(grep -vc -- '--max-time' "$SM/curl.log")"
expect_eq "smoke: no curl call skips TLS verification" 0 "$(grep -cE -- '(^| )(-k|--insecure)( |$)' "$SM/curl.log")"

# Agent token exchange (roadmap ficha 05): smoke.sh does the runbook's hand test once AGENT_TOKEN_EXCHANGE is shadow/on.
AX=(AGENT_TOKEN_EXCHANGE=shadow AGENT_TOKEN_EXCHANGE_CLIENT_SECRET=FAKE-AGENT-SECRET)
smoke -- "${AX[@]}"
expect_eq "smoke: agent exchange on a healthy realm passes (exit 0)" 0 "$rc"
expect_has "  the exchanged token is checked" "agent token exchange (shadow): tplan-agent-runtime got a 300s token for japan-trip-api with tplan:read" "$out"
expect_has "  asking for more is refused" "asking for tplan:write too is refused (HTTP 400)" "$out"
expect_has "  two more checks than the default run" "Smoke test passed: 24 checks, 0 warning(s)." "$out"
for secret in FAKE-AGENT-SECRET FAKE-DELEGATED FAKE-ACCESS; do
  case "$out" in *"$secret"*) t_fail "smoke: output never shows $secret" ;; *) t_ok "smoke: output never shows $secret" ;; esac
  if grep -q "$secret" "$SM/curl.log"; then t_fail "smoke: $secret never on a curl command line"; else t_ok "smoke: $secret never on a curl command line"; fi
done
smoke --
expect_has "smoke: with the exchange off it is not tried" "Smoke test passed: 22 checks" "$out"
expect_not_has "  and says nothing about it" "agent token exchange" "$out"
smoke xchg_narrow -- "${AX[@]}"
expect_has "smoke: a realm that drops tplan:write passes" "asking for tplan:write too comes back narrowed to tplan:read" "$out"
smoke_fails "the exchange on without its secret" none "AGENT_TOKEN_EXCHANGE=on but AGENT_TOKEN_EXCHANGE_CLIENT_SECRET is empty" AGENT_TOKEN_EXCHANGE=on
smoke_fails "a wrong agent secret" none "agent token exchange refused (HTTP 401, unauthorized_client)" AGENT_TOKEN_EXCHANGE=shadow AGENT_TOKEN_EXCHANGE_CLIENT_SECRET=wrong
smoke_fails "Standard Token Exchange off on the client" xchg_off "agent token exchange refused (HTTP 403, access_denied)" "${AX[@]}"
smoke_fails "a realm that grants tplan:write" xchg_widen "agent token exchange widens: asking for tplan:write too returned a token where it carries tplan:write" "${AX[@]}"
smoke_fails "an hour-long delegated token" xchg_long "the token is wrong: it lives 3600s, the backend accepts at most 600s" "${AX[@]}"
smoke_fails "a delegated token for someone else" xchg_other_sub "the token is wrong: sub is not the smoke user's" "${AX[@]}"

smoke_fails "a redirect page missing in Keycloak" missing_page=trip-edit.html "login from trip-edit.html would fail: Keycloak says 'Invalid parameter: redirect_uri'"
expect_has "  the hint says keycloak-apply" "./scripts/keycloak-apply.sh" "$out"
sed "s/'trip-edit.html'\]/'trip-edit.html', 'newpage.html']/" "$REPO/frontend/src/auth/keycloak.ts" > "$SM/keycloak.ts"
smoke_fails "a page added to LOGIN_REDIRECT_PAGES is picked up at run time" none "login from newpage.html would fail" SMOKE_KEYCLOAK_TS="$SM/keycloak.ts"
smoke_fails "an unreadable page list" none "cannot read LOGIN_REDIRECT_PAGES" SMOKE_KEYCLOAK_TS="$SM/missing.ts"
smoke_fails "a wildcard redirect in the realm" wildcard "Keycloak ACCEPTS an unregistered redirect_uri"
smoke_fails "an issuer mismatch" issuer_mismatch "issuer is 'https://other.example/auth/realms/japan-trip'"
smoke_fails "Spanish login text missing" no_spanish "language: es page NOT Spanish"
smoke_fails "sign-up open although REGISTRATION_ENABLED=false" reg_open "sign-up is OPEN but REGISTRATION_ENABLED=false" REGISTRATION_ENABLED=false
smoke_fails "sign-up closed although REGISTRATION_ENABLED=true" none "sign-up is CLOSED but REGISTRATION_ENABLED=true" REGISTRATION_ENABLED=true
smoke reg_open -- REGISTRATION_ENABLED=true
expect_has "smoke: sign-up open and wanted is reported" "sign-up is open (REGISTRATION_ENABLED=true)" "$out"
expect_eq "  and passes" 0 "$rc"
smoke_fails "the admin console reachable publicly" admin_open "reachable on the public URL (expected 403/404): /auth/admin/=200"
# OWNER-ADMIN-02: with KC_ADMIN_VIA_TAILSCALE=true the check changes (the fake plays a gated proxy with kc_gated).
ON_VARS=(KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=owner@example.test)
smoke kc_gated -- "${ON_VARS[@]}"
expect_eq "smoke ON (server): healthy gate passes" 0 "$rc"
expect_has "  public URL and local proxy refuse the owner header; the tailnet listener requires it (A3)" "admin console and master realm: 404 on the public URL and the local proxy even with the owner's Tailscale-User-Login; on the tailnet admin listener 404 without it, served with it" "$out"
expect_has "  the tailnet listener is probed with the public name and the tailnet port" "Host: smoke.example.test:9443" "$(cat "$SM/curl.log")"
expect_has "  the master realm issuer is checked on the tailnet port" "master realm issuer is the tailnet admin URL (https://smoke.example.test:9443/auth)" "$out"
expect_has "  the owner is told the exact external spoof test" "KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=owner@example.test PUBLIC_HOST=smoke.example.test ./scripts/smoke.sh --public-only" "$out"
expect_has "  as a fixed WARN, mandatory until run" "[WARN] MANDATORY until you have run it: the forged-header test from OUTSIDE the tailnet" "$out"
smoke kc_gated -- KC_ADMIN_VIA_TAILSCALE= KC_ADMIN_TAILSCALE_LOGIN=owner@example.test
expect_eq "smoke default-on (variable empty) + login: gate checks pass" 0 "$rc"
expect_has "  the mandatory WARN is there too" "MANDATORY until you have run it" "$out"
smoke_fails "ON (server): console open without the header" "admin_open" "without header=200 (expected 404)" "${ON_VARS[@]}"
smoke_fails "ON (server): the owner header is refused" "gate_denies_owner" "with the owner header=404" "${ON_VARS[@]}"
smoke_fails "ON (server): the public proxy honours the owner header (pre-A3 behaviour)" "public_gate" "local proxy /auth/admin/ with the owner header=200 (expected 404)" "${ON_VARS[@]}"
smoke_fails "ON (server): a forged header works on the public URL" "spoof_accepted" "public URL /auth/admin/ with the owner header=200 (expected 404)" "${ON_VARS[@]}"
smoke_fails "OFF: a forged header works on the public URL" "spoof_accepted" "/auth/admin/ with FORGED header=200" KC_ADMIN_TAILSCALE_LOGIN=owner@example.test
smoke kc_gated master_iss_public -- "${ON_VARS[@]}"
expect_eq "smoke ON: master realm Frontend URL not set is a warning, not a failure" 0 "$rc"
expect_has "  and says what to set" "the browser console cannot log in until the master realm's Frontend URL is https://smoke.example.test:9443/auth" "$out"
smoke kc_gated -- KC_ADMIN_VIA_TAILSCALE=
expect_eq "smoke default-on without a login does not fail (console closed)" 0 "$rc"
expect_has "  but warns that the login is missing" "KC_ADMIN_TAILSCALE_LOGIN is empty: the console stays CLOSED for everyone" "$out"
expect_has "  and still proves the console is not public" "admin console and master realm are not public (403/404)" "$out"
case "$out" in *"MANDATORY until"*) t_fail "  no mandatory reminder while closed" ;; *) t_ok "  no mandatory reminder while closed" ;; esac
smoke admin_open -- KC_ADMIN_VIA_TAILSCALE=
expect_eq "smoke default-on without a login: an open console still FAILS" 1 "$rc"
smoke -- HOST_MODE=subdomains DOMAIN=example.com CLOUDFLARE_TUNNEL_TOKEN=t KC_ADMIN_VIA_TAILSCALE=
expect_has "smoke with an unsupported host mode warns, does not abort" "needs HOST_MODE=single-host with INGRESS=funnel" "$out"
smoke -- KC_ADMIN_VIA_TAILSCALE=false
case "$out" in *"MANDATORY until"*|*"stays CLOSED"*) t_fail "smoke explicit false: no admin-gate warnings" ;; *) t_ok "smoke explicit false: no admin-gate warnings" ;; esac
pub() { # flags... -- VAR=value...: smoke.sh --public-only from "outside the tailnet" against the fake
  : > "$SM/flags"; : > "$SM/curl.log"
  while [ $# -gt 0 ] && [ "$1" != -- ]; do printf '%s\n' "$1" >> "$SM/flags"; shift; done
  [ "${1:-}" != -- ] || shift
  out="$(env SELFHOST_ENV_FILE="$SM/none.env" PATH="$SM/bin:$PATH" SMOKE_PUBLIC_BASE="http://127.0.0.1:$SP" FRONTEND_ORIGIN="http://127.0.0.1:$SP" \
    SMOKE_TIMEOUT=5 SMOKE_RETRY_WAIT=0 PUBLIC_HOST=smoke.example.test "$@" "$SCRIPTS/smoke.sh" --public-only 2>&1)"; rc=$?
}
pub kc_gated -- "${ON_VARS[@]}"
expect_eq "smoke ON --public-only: no header = 404 and forged header = 404 passes" 0 "$rc"
expect_has "  says both were tried" "404 on the public URL without the header AND with a forged Tailscale-User-Login" "$out"
expect_has "  the forged header is the owner's login" "Tailscale-User-Login: owner@example.test" "$(cat "$SM/curl.log")"
expect_has "  the fixed WARN with the exact command is printed here too" "[WARN] MANDATORY until you have run it: the forged-header test from OUTSIDE the tailnet (phone on mobile data, Tailscale off): KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=owner@example.test PUBLIC_HOST=smoke.example.test ./scripts/smoke.sh --public-only" "$out"
pub kc_gated -- "${ON_VARS[@]}" FORGED_HEADER_TEST_DONE=2026-10-20
expect_eq "smoke ON --public-only with FORGED_HEADER_TEST_DONE: passes" 0 "$rc"
expect_has "  the WARN becomes an OK line with the date" "[ OK ] forged-header test from OUTSIDE the tailnet: recorded as verified on 2026-10-20" "$out"
expect_has "  and says the run itself does not prove the public side" "this run does not prove the public side" "$out"
case "$out" in *"MANDATORY until"*) t_fail "  no MANDATORY WARN when the date is recorded" ;; *) t_ok "  no MANDATORY WARN when the date is recorded" ;; esac
pub kc_gated -- "${ON_VARS[@]}" FORGED_HEADER_TEST_DONE=2026-02-30
expect_eq "smoke: an impossible date is an error" 1 "$rc"
expect_has "  names the variable" "FORGED_HEADER_TEST_DONE='2026-02-30' is not a real date" "$out"
pub kc_gated -- "${ON_VARS[@]}" FORGED_HEADER_TEST_DONE=yesterday
expect_eq "smoke: a non-date is an error" 1 "$rc"
pub kc_gated -- "${ON_VARS[@]}" FORGED_HEADER_TEST_DONE=2028-02-29
expect_has "  a leap day is accepted" "recorded as verified on 2028-02-29" "$out"
pub admin_open -- "${ON_VARS[@]}"
expect_eq "smoke ON --public-only: console open without a header fails" 1 "$rc"
expect_has "  names it" "/auth/admin/ without header=200" "$out"
pub spoof_accepted -- "${ON_VARS[@]}"
expect_eq "smoke ON --public-only: a forged header that works FAILS" 1 "$rc"
expect_has "  names it" "/auth/admin/ with FORGED header=200" "$out"
expect_has "  tells to repeat from outside the tailnet" "OUTSIDE the tailnet" "$out"
pub --
expect_eq "smoke --public-only with nothing set (default on, no login): console closed check passes" 0 "$rc"
expect_has "  warns that the login is missing" "KC_ADMIN_TAILSCALE_LOGIN is empty" "$out"
pub -- KC_ADMIN_VIA_TAILSCALE=true "KC_ADMIN_TAILSCALE_LOGIN=bad login"
expect_eq "smoke --public-only with a malformed login FAILS" 1 "$rc"
expect_has "  names the login" "is not a Tailscale login" "$out"
pub admin_open -- KC_ADMIN_VIA_TAILSCALE=false
expect_eq "smoke OFF --public-only: the current check still fails an open console" 1 "$rc"
expect_has "  with the current message" "reachable on the public URL (expected 403/404): /auth/admin/=200" "$out"
pub -- KC_ADMIN_VIA_TAILSCALE=false
expect_has "smoke OFF --public-only: the current passing line" "admin console and master realm are not public (403/404)" "$out"
case "$out" in *"pass KC_ADMIN_VIA_TAILSCALE=true"*) t_fail "  explicit false: no spoof-test hint" ;; *) t_ok "  explicit false: no spoof-test hint" ;; esac
pub --
expect_has "smoke --public-only default: hint for the spoof test" "pass KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=<login>" "$out"
# Connection retries: only failed connections (HTTP 000), twice more, never a real HTTP status.
hits() { curl -s "http://127.0.0.1:$SP/__hits?p=$1"; }
fake_reset() { curl -s -o /dev/null "http://127.0.0.1:$SP/__reset"; }
READY="public http://127.0.0.1:$SP/api/health/ready: 200 ready"
fake_reset; pub transient=2 -- KC_ADMIN_VIA_TAILSCALE=false
expect_eq "smoke retry: a transient connection failure passes" 0 "$rc"
expect_has "  shows how many retries it took" "$READY (after 2 retries)" "$out"
expect_eq "  the health URL was tried 3 times, plus once for the later check that reads it" 4 "$(hits /api/health/ready)"
expect_has "  counted as a warning (step 6 skipped + the retried check), not a failure" "2 warning(s)." "$out"
fake_reset; pub transient=99 -- KC_ADMIN_VIA_TAILSCALE=false
expect_eq "smoke retry: a permanent connection failure fails" 1 "$rc"
expect_has "  says so" "connection failed after 3 attempts" "$out"
expect_has "  keeps the usual message" "public http://127.0.0.1:$SP/api/health/ready: 000 (expected 200 ready)" "$out"
expect_eq "  and each of the 2 public health checks tried exactly 3 times (2 retries each)" 6 "$(hits /api/health/ready)"
fake_reset; pub transient=99 -- KC_ADMIN_VIA_TAILSCALE=false SMOKE_MAX_RETRIES=1
expect_eq "smoke retry: the per-run cap limits the retries (1 retry in all, the next check gets one attempt)" 3 "$(hits /api/health/ready)"
# 2 requests, not 1: smoke.sh asks each admin path once without and once with a forged Tailscale-User-Login (A3).
fake_reset; pub -- KC_ADMIN_VIA_TAILSCALE=false
expect_eq "smoke retry: a real 404 is never retried (one request without, one with the forged header)" 2 "$(hits /auth/admin/)"
fake_reset; pub admin_open -- KC_ADMIN_VIA_TAILSCALE=false
expect_eq "smoke retry: a real 200 where 404 is expected is not retried either" 2 "$(hits /auth/admin/)"
fake_reset; smoke transient=2 --
expect_eq "smoke retry: full mode with a flaky local proxy passes" 0 "$rc"
expect_has "  reports the retries" "(after 2 retries)" "$out"
expect_eq "smoke retry: every curl call still has --max-time" 0 "$(grep -vc -- '--max-time' "$SM/curl.log")"
fake_reset; smoke transient=2 --
case "$out" in *Sup3r-S3cret-PW*) t_fail "smoke retry: the password never appears" ;; *) t_ok "smoke retry: the password never appears" ;; esac
if grep -q "Sup3r-S3cret-PW" "$SM/curl.log"; then t_fail "smoke retry: no secret on a curl command line"; else t_ok "smoke retry: no secret on a curl command line"; fi
fake_reset
smoke_fails "a protected path answering without a token" protected_open "expected 401 but got: /trips (no token 200, forged token 200)"
smoke_fails "API not ready" ready_503 "public http://127.0.0.1:$SP/api/health/ready: 503"
expect_has "  the local proxy fails too" "local proxy /api/health/ready: 503" "$out"
smoke_fails "a missing CSP on the Pages" no_csp "CSP missing"
smoke_fails "unsafe-inline in script-src" csp_inline "CSP unsafe-inline"
smoke_fails "no HSTS on the API" no_api_hsts "public API is missing: Strict-Transport-Security"
smoke_fails "no HSTS on the Pages" no_pages_hsts "Pages (http://127.0.0.1:$SP/tplan) sends no Strict-Transport-Security"
smoke_fails "a wildcard CORS answer" cors_wildcard "CORS preflight from https://evil.example got Access-Control-Allow-Origin '*'"
expect_has "  also for the real origin (must be exact)" "CORS preflight from http://127.0.0.1:$SP: Access-Control-Allow-Origin '*'" "$out"
smoke_fails "step 6 with a wrong password" none "step 6: sign-in as the smoke user did not reach the app" SMOKE_PASSWORD=Wr0ng-Passw0rd-XYZ
case "$out" in *Wr0ng-Passw0rd-XYZ*) t_fail "smoke: a wrong password is never printed" ;; *) t_ok "smoke: a wrong password is never printed" ;; esac
smoke_fails "token endpoint without CORS" no_token_cors "token endpoint sends no CORS header"
smoke_fails "logout that does not end the session" logout_noop "logout: HTTP 204, and the refresh token afterwards answered 200"

smoke -- SMOKE_USERNAME= SMOKE_PASSWORD=
expect_eq "smoke: step 6 unset is skipped, not failed" 0 "$rc"
expect_has "  says so" "step 6 skipped: SMOKE_USERNAME / SMOKE_PASSWORD not set" "$out"
# --public-only: no .env at all, only PUBLIC_HOST (here through the SMOKE_PUBLIC_BASE test hook).
out="$(env SELFHOST_ENV_FILE="$SM/none.env" PATH="$SM/bin:$PATH" SMOKE_PUBLIC_BASE="http://127.0.0.1:$SP" FRONTEND_ORIGIN="http://127.0.0.1:$SP" \
  SMOKE_TIMEOUT=5 SMOKE_RETRY_WAIT=0 PUBLIC_HOST=smoke.example.test "$SCRIPTS/smoke.sh" --public-only 2>&1)"; rc=$?
expect_eq "smoke --public-only works without a .env" 0 "$rc"
expect_has "  says which mode" "mode: --public-only" "$out"
case "$out" in *"local proxy"*) t_fail "  and does not call the local proxy" ;; *) t_ok "  and does not call the local proxy" ;; esac
out="$(env -u PUBLIC_HOST SELFHOST_ENV_FILE="$SM/none.env" "$SCRIPTS/smoke.sh" --public-only 2>&1)"; rc=$?
expect_eq "smoke --public-only without PUBLIC_HOST fails" 1 "$rc"
expect_has "  and says what to set" "--public-only needs PUBLIC_HOST" "$out"
# Nothing listens: still ends (timeouts) and fails.
out="$(env SELFHOST_ENV_FILE="$SM/env" SMOKE_PUBLIC_BASE="http://127.0.0.1:1" FRONTEND_ORIGIN="http://127.0.0.1:1" PROXY_PORT=1 SMOKE_TIMEOUT=2 SMOKE_RETRY_WAIT=0 "$SCRIPTS/smoke.sh" 2>&1)"; rc=$?
expect_eq "smoke: nothing answering fails (exit 1)" 1 "$rc"
expect_has "  summary is loud" "SMOKE TEST FAILED" "$out"
expect_has "  and says nothing was rolled back" "Nothing was rolled back" "$out"
expect_has "smoke: unknown argument is refused" "unknown argument" "$("$SCRIPTS/smoke.sh" --bogus 2>&1)"

# FRONTEND_MODE=selfhost: the same checks against a fake that plays the kit's own frontend at the root
# of the API/Keycloak origin, with the old Pages site registered as an extra frontend.
SF="$WORK/smokefe"; mkdir -p "$SF"; : > "$SF/flags"; rm -f "$SF/port"
FAKE_SELFHOST=1 FAKE_EXTRA_URLS="https://old.example.org/tplan/" python3 -I "$HERE/smoke-fake-server.py" "$SF/port" "$SF/flags" "$REPO" &
smoke_fe_srv=$!
trap 'kill "$smoke_srv" "$smoke_fe_srv" 2>/dev/null; rm -rf "$WORK"' EXIT
for _ in $(seq 50); do [ -s "$SF/port" ] && break; sleep 0.1; done
SFP="$(cat "$SF/port" 2>/dev/null || echo 1)"
smoke_fe() { # FLAGS... -- [VAR=value...]
  : > "$SF/flags"
  while [ $# -gt 0 ] && [ "$1" != -- ]; do printf '%s\n' "$1" >> "$SF/flags"; shift; done
  [ "${1:-}" != -- ] || shift
  out="$(env SELFHOST_ENV_FILE="$SM/env" PATH="$SM/bin:$PATH" SMOKE_PUBLIC_BASE="http://127.0.0.1:$SFP" FRONTEND_MODE=selfhost \
    FRONTEND_ORIGIN=https://old.example.org FRONTEND_BASE_PATH=/tplan PROXY_PORT="$SFP" SMOKE_TIMEOUT=5 \
    SMOKE_USERNAME=smoke@example.test SMOKE_PASSWORD=Sup3r-S3cret-PW "$@" "$SCRIPTS/smoke.sh" 2>&1)"; rc=$?
}
smoke_fe_fails() { # name flag expected-text [VAR=value...]
  local name="$1" flag="$2" want="$3"; shift 3
  smoke_fe "$flag" -- "$@"
  expect_eq "smoke (selfhost): $name exits 1" 1 "$rc"
  expect_has "  names the problem" "$want" "$out"
  expect_has "  and prints a fix hint" "fix: " "$out"
}
smoke_fe --
expect_eq "smoke (selfhost): healthy stack passes (exit 0)" 0 "$rc"
expect_has "  the login redirect check uses the same-origin pages" "login page served for 5 of 5 redirect pages: dashboard.html profile.html index.html trip.html trip-edit.html" "$out"
expect_has "  the old Pages site is accepted too, with its own base path" "login also accepted from the extra frontend https://old.example.org/tplan/dashboard.html" "$out"
expect_has "  frontend headers are checked as the frontend's" "Frontend: Strict-Transport-Security present" "$out"
expect_has "  nosniff is required, not just noted" "Frontend: X-Content-Type-Options nosniff" "$out"
expect_has "  home page, hashed bundle, sw.js, manifest, trip-edit.html and 404 are checked" "Frontend (self-hosted): home page, hashed bundle (/assets/index-abc123.js), sw.js, manifest, trip-edit.html and 404 behave" "$out"
expect_has "  CORS is only checked for the OTHER frontend" "CORS preflight from the other frontend https://old.example.org allowed" "$out"
expect_not_has "  no CORS check for its own origin" "CORS preflight from http://127.0.0.1:$SFP" "$out"
expect_has "  evil origins are still refused" "CORS preflight from https://evil.example refused" "$out"
expect_has "  step 6 works on the same-origin pages" "logout: 204, the refresh token is dead afterwards" "$out"
smoke_fe -- FRONTEND_PAGES_ALSO=false
expect_eq "smoke (selfhost, Pages retired): passes" 0 "$rc"
expect_not_has "  and no longer expects the old site" "extra frontend" "$out"
expect_not_has "  nor its CORS" "other frontend" "$out"
smoke_fe_fails "an immutable bundle that is not immutable" no_immutable "Cache-Control 'no-cache' (expected one year, immutable)"
smoke_fe_fails "a service worker the browser may cache" sw_cached "/sw.js cacheable without revalidation"
smoke_fe_fails "an SPA fallback (unknown paths answer 200)" spa_fallback "an unknown path answers HTTP 200 instead of 404"
smoke_fe_fails "no clickjacking protection" no_frame_ancestors "without CSP frame-ancestors 'none'"
smoke_fe_fails "no nosniff" no_nosniff "Frontend (http://127.0.0.1:$SFP) sends no X-Content-Type-Options: nosniff"
smoke_fe_fails "no page CSP" no_csp "Frontend: "
smoke_fe_fails "the old Pages site missing from Keycloak" missing_extra "login from the extra frontend https://old.example.org/tplan/dashboard.html would fail"
smoke_fe_fails "the old Pages site missing from CORS" no_extra_cors "CORS preflight from the other frontend https://old.example.org"
smoke_fe_fails "no HSTS on the frontend" no_pages_hsts "Frontend (http://127.0.0.1:$SFP) sends no Strict-Transport-Security"
smoke_fe_fails "a redirect page missing in Keycloak" missing_page=trip-edit.html "login from trip-edit.html would fail"
# --public-only: the mode comes from the environment, no .env needed.
: > "$SF/flags"
out="$(env SELFHOST_ENV_FILE="$SM/none.env" PATH="$SM/bin:$PATH" SMOKE_PUBLIC_BASE="http://127.0.0.1:$SFP" FRONTEND_MODE=selfhost FRONTEND_ORIGIN=https://old.example.org FRONTEND_BASE_PATH=/tplan \
  SMOKE_TIMEOUT=5 PUBLIC_HOST=smoke.example.test "$SCRIPTS/smoke.sh" --public-only 2>&1)"; rc=$?
expect_eq "smoke --public-only (selfhost) passes" 0 "$rc"
expect_has "  and checks the self-hosted frontend" "Frontend (self-hosted):" "$out"
out="$(env SELFHOST_ENV_FILE="$SM/none.env" PATH="$SM/bin:$PATH" SMOKE_PUBLIC_BASE="http://127.0.0.1:$SFP" FRONTEND_MODE=nope PUBLIC_HOST=smoke.example.test "$SCRIPTS/smoke.sh" --public-only 2>&1)"; rc=$?
expect_eq "smoke refuses an unknown FRONTEND_MODE" 1 "$rc"
expect_has "  and says so" "FRONTEND_MODE must be pages or selfhost" "$out"
# The default (pages) mode is the very same checks as before this feature.
expect_has "smoke (pages): no self-hosted frontend section" "Smoke test passed: 22 checks" "$(smoke -- >/dev/null; echo "$out")"

# update.sh / deploy.sh hooks, against a copy of the scripts whose heavy steps are stubs.
UT="$WORK/upd"; mkdir -p "$UT/deploy/selfhost" "$UT/config"
cp -r "$HERE/../scripts" "$UT/deploy/selfhost/scripts"
cp "$REPO/config/deploy-defaults.json" "$UT/config/"
for s in backup deploy keycloak-apply smoke; do
  # shellcheck disable=SC2016  # the stub script must keep its literal $UPD_LOG
  printf '#!/usr/bin/env bash\necho "%s $*" >> "$UPD_LOG"\nexit "${STUB_%s_RC:-0}"\n' "$s" "$(echo "$s" | tr '[:lower:]-' '[:upper:]_')" > "$UT/deploy/selfhost/scripts/$s.sh"
done
git init -q "$UT" 2>/dev/null
upd() { : > "$WORK/upd.log"; out="$(env UPD_LOG="$WORK/upd.log" SELFHOST_ENV_FILE="$SM/env" "$@" 2>&1)"; rc=$?; log="$(cat "$WORK/upd.log")"; }
upd "$UT/deploy/selfhost/scripts/update.sh" --no-pull
expect_eq "update.sh: passing smoke test -> exit 0" 0 "$rc"
expect_has "  deploy.sh ran without its own smoke test" "deploy --no-smoke" "$log"
expect_eq "  smoke ran exactly once" 1 "$(grep -c '^smoke' "$WORK/upd.log")"
expect_eq "  and right after the Keycloak plan" "keycloak-apply --dry-run" "$(grep -B1 '^smoke' "$WORK/upd.log" | head -1)"
upd env STUB_SMOKE_RC=1 "$UT/deploy/selfhost/scripts/update.sh" --no-pull
expect_eq "update.sh: failing smoke test -> exit 1" 1 "$rc"
expect_has "  loud FAIL line" "UPDATE FINISHED BUT THE LIVE SITE FAILED ITS SMOKE TEST" "$out"
expect_has "  says nothing was rolled back" "Nothing was rolled back" "$out"
case "$log" in *checkout*|*restore*) t_fail "  and rolls nothing back" ;; *) t_ok "  and rolls nothing back" ;; esac
upd "$UT/deploy/selfhost/scripts/update.sh" --no-pull --no-smoke
expect_eq "update.sh --no-smoke skips it" 0 "$(grep -c '^smoke' "$WORK/upd.log")"
upd env STUB_SMOKE_RC=1 "$UT/deploy/selfhost/scripts/update.sh" --no-pull --dry-run
expect_eq "update.sh --dry-run does not run it (exit 0)" 0 "$rc"
expect_eq "  smoke not called" 0 "$(grep -c '^smoke' "$WORK/upd.log")"
# deploy.sh itself needs Docker: check the wiring statically.
# shellcheck disable=SC2016  # literal text of deploy.sh is what is checked
expect_has "deploy.sh runs smoke.sh and only warns on failure" 'if ! "$SELFHOST_DIR/scripts/smoke.sh"; then' "$(cat "$SCRIPTS/deploy.sh")"
expect_has "deploy.sh has --no-smoke" "--no-smoke) SMOKE=0" "$(cat "$SCRIPTS/deploy.sh")"

# --- logs-report.sh and alert-hook.sh (OBS-02, RECOVERY-ALERT-01) --------------------------
# Fake log files and stub docker/curl; no Docker daemon, no network, nothing is installed.
LR="$SCRIPTS/logs-report.sh"; AH="$SCRIPTS/alert-hook.sh"
if ! command -v jq >/dev/null 2>&1; then
  t_ok "logs-report.sh / alert-hook.sh tests skipped (jq not installed; the scripts say so and exit 3)"
else
  mkdir -p "$WORK/lr" "$WORK/abin"
  # A quiet log, and a noisy one in `docker compose logs` format (service prefix) with a non-JSON line,
  # a PII-looking field and every event the report counts.
  printf '%s\n' '{"level":"info","ts":"2026-10-27T10:00:00.000Z","event":"recovery.client_used","operation":"account_recovery","uses_in_window":1}' \
    '{"level":"info","event":"request","method":"GET","path":"/api/trips","status":200,"ms":12}' > "$WORK/lr/quiet.log"
  {
    echo 'backend  | {"level":"info","ts":"2026-10-27T10:00:00.000Z","event":"recovery.client_used","operation":"account_recovery","uses_in_window":1}'
    echo 'backend  | {"level":"info","ts":"2026-10-27T10:01:00.000Z","event":"recovery.client_used","operation":"password_change","user_ref":"933d5198","uses_in_window":2}'
    echo 'backend  | {"level":"warn","ts":"2026-10-27T10:05:00.000Z","event":"recovery.client_anomaly","uses_in_window":6,"threshold":5}'
    echo 'backend  | {"level":"error","event":"recovery.keycloak_token_failed","status":401}'
    echo 'backend  | {"level":"warn","event":"auth.jwt_rejected","reason":"expired","email":"leak@example.com"}'
    echo 'backend  | {"level":"warn","event":"ratelimit.exceeded","policy":"recovery-ip","bucket":"ip"}'
    echo 'backend  | {"level":"error","event":"http.unhandled_error","status":500}'
    echo 'backend  | {"level":"error","event":"request","method":"GET","path":"/api/x","status":503,"ms":1500}'
    echo 'backend  | {"level":"info","event":"request","method":"POST","path":"/api/y","status":429,"ms":3}'
    echo 'backend  | listening on :8787 (not JSON)'
  } > "$WORK/lr/noisy.log"
  lr() { out="$(env NO_COLOR=1 "$LR" "$@" 2>&1)"; rc=$?; }

  lr --file "$WORK/lr/quiet.log"
  expect_eq "logs-report.sh: a quiet log exits 0" 0 "$rc"
  expect_has "  says there is no recovery client anomaly" "no recovery client anomaly" "$out"
  expect_has "  counts one recovery client use" "recovery client used:   1" "$out"
  lr --file "$WORK/lr/noisy.log"
  expect_eq "logs-report.sh: a recovery client anomaly exits 1" 1 "$rc"
  expect_has "  reports the 5xx request" "5xx responses:          1" "$out"
  expect_has "  reports the unhandled error" "unhandled errors:       1" "$out"
  expect_has "  reports the 429" "429 responses:          1" "$out"
  expect_has "  reports the rate limit hit with its policy" "recovery-ip x1" "$out"
  expect_has "  reports auth.jwt_rejected with the reason" "expired x1" "$out"
  expect_has "  reports the slow request" "slow requests (>=1000 ms): 1" "$out"
  expect_has "  reports recovery use by operation" "password_change x1" "$out"
  expect_has "  warns about the refused recovery token" "token refused 1" "$out"
  expect_has "  names the anomaly and the doc section" "Recovery client alert" "$out"
  expect_not_has "  never prints a log field (no e-mail)" "leak@example.com" "$out"
  expect_not_has "  never prints a user reference" "933d5198" "$out"
  json="$("$LR" --json --file "$WORK/lr/noisy.log" 2>&1)"; rc=$?
  expect_eq "logs-report.sh --json: exit 1 on anomaly, like the text report" 1 "$rc"
  expect_eq "  is one JSON object with the counts" "9|2|1|1|1|6" "$(printf '%s' "$json" | jq -r '[.lines, .recovery.used, .recovery.anomalies, .http_5xx, .jwt_rejected, (.recovery.anomalies + .status_429 + .slow_requests + .unhandled_errors + .ratelimit_exceeded + .recovery.token_failed)] | join("|")' 2>&1)"
  expect_eq "  logs-report.sh --json on a quiet log exits 0" 0 "$("$LR" --json --file "$WORK/lr/quiet.log" >/dev/null 2>&1; echo $?)"
  expect_eq "logs-report.sh reads stdin with --file -" 1 "$(cat "$WORK/lr/noisy.log" | "$LR" --file - >/dev/null 2>&1; echo $?)"
  lr --file "$WORK/lr/missing.log"
  expect_eq "logs-report.sh: unreadable file exits 3" 3 "$rc"
  lr --since 'a b'
  expect_eq "logs-report.sh: bad --since exits 2" 2 "$rc"
  lr --bogus
  expect_eq "logs-report.sh: unknown argument exits 2" 2 "$rc"
  lr --help
  expect_eq "logs-report.sh --help exits 0" 0 "$rc"
  : > "$WORK/lr/empty.log"
  lr --file "$WORK/lr/empty.log"
  expect_eq "logs-report.sh: an empty log is not an error" 0 "$rc"
  expect_has "  but says no JSON lines were found" "no JSON log lines" "$out"
  # shellcheck disable=SC2016  # literal text of status.sh is what is checked
  expect_has "status.sh calls logs-report.sh" '"$SELFHOST_DIR/scripts/logs-report.sh" --since 24h' "$(cat "$SCRIPTS/status.sh")"

  # alert-hook.sh: stub curl and docker record their calls; the ntfy URL is a secret and must never be printed.
  cat > "$WORK/abin/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >> "$ALERT_LOG"
[ "${CURL_STUB_RC:-0}" = 0 ] || { echo "curl: (22) The requested URL returned error: 404 for ${*: -1}" >&2; exit "$CURL_STUB_RC"; }
EOF
  cat > "$WORK/abin/docker" <<'EOF'
#!/usr/bin/env bash
echo "docker $*" >> "$ALERT_LOG"
printf '%s' "$ALERT_SUBJECT" > "$ALERT_LOG.subject"; printf '%s' "$ALERT_BODY" > "$ALERT_LOG.body"
exit "${DOCKER_STUB_RC:-0}"
EOF
  chmod +x "$WORK/abin/curl" "$WORK/abin/docker"
  export ALERT_LOG="$WORK/alert.log"
  NTFY_URL="https://ntfy.example.net/very-secret-topic-123"
  ah() { : > "$ALERT_LOG"; out="$(env PATH="$WORK/abin:$PATH" NO_COLOR=1 "$@" 2>&1)"; rc=$?; alog="$(cat "$ALERT_LOG")"; }
  ntfy_env=(ALERT_HOOK=ntfy "ALERT_NTFY_URL=$NTFY_URL")

  ah "$AH" --file "$WORK/lr/noisy.log"
  expect_eq "alert-hook.sh is off by default (exit 0)" 0 "$rc"
  expect_has "  says alerts are off" "Alerts are off" "$out"
  expect_eq "  and calls nothing" "" "$alog"
  ah env ALERT_HOOK=off "ALERT_NTFY_URL=$NTFY_URL" "$AH" --file "$WORK/lr/noisy.log"
  expect_eq "alert-hook.sh: ALERT_HOOK=off sends nothing even with a URL set" "" "$alog"

  ah env ALERT_HOOK=pigeon "$AH" --file "$WORK/lr/noisy.log"
  expect_eq "alert-hook.sh: unknown ALERT_HOOK exits 2" 2 "$rc"
  ah env ALERT_HOOK=email ALERT_EMAIL_TO= "$AH" --file "$WORK/lr/noisy.log"
  expect_eq "alert-hook.sh: email without ALERT_EMAIL_TO exits 2" 2 "$rc"
  ah env ALERT_HOOK=email "ALERT_EMAIL_TO=a@b.org,c@d.org" "$AH" --file "$WORK/lr/noisy.log"
  expect_eq "alert-hook.sh: more than one recipient exits 2" 2 "$rc"
  ah env ALERT_HOOK=ntfy ALERT_NTFY_URL=ftp://x/y "$AH" --file "$WORK/lr/noisy.log"
  expect_eq "alert-hook.sh: ntfy needs an http(s) URL (exit 2)" 2 "$rc"
  ah env "${ntfy_env[@]}" ALERT_5XX_MAX=lots "$AH" --file "$WORK/lr/noisy.log"
  expect_eq "alert-hook.sh: non-numeric limit exits 2" 2 "$rc"

  ah env "${ntfy_env[@]}" "$AH" --file "$WORK/lr/quiet.log"
  expect_eq "alert-hook.sh: quiet logs exit 0" 0 "$rc"
  expect_has "  say nothing to report" "Nothing to report" "$out"
  expect_eq "  and send nothing" "" "$alog"

  ah env "${ntfy_env[@]}" "$AH" --file "$WORK/lr/noisy.log" --dry-run
  expect_eq "alert-hook.sh --dry-run exits 0" 0 "$rc"
  expect_has "  shows the reason" "recovery client used in bursts" "$out"
  expect_eq "  and sends nothing" "" "$alog"

  ah env "${ntfy_env[@]}" "$AH" --file "$WORK/lr/noisy.log"
  expect_eq "alert-hook.sh ntfy: anomaly in the logs sends one alert (exit 0)" 0 "$rc"
  expect_eq "  curl called once" 1 "$(printf '%s' "$alog" | grep -c '^curl')"
  expect_has "  posts to the configured URL" "$NTFY_URL" "$alog"
  expect_has "  with the recovery reason in the body" "recovery client used in bursts" "$alog"
  expect_has "  and the refused token" "recovery client token refused 1 time" "$alog"
  expect_not_has "  never prints the ntfy URL" "very-secret-topic-123" "$out"
  expect_has "  prints only the host" "ntfy.example.net" "$out"
  expect_not_has "  never puts a log field in the message" "leak@example.com" "$alog$out"

  ah env "${ntfy_env[@]}" CURL_STUB_RC=22 "$AH" --file "$WORK/lr/noisy.log"
  expect_eq "alert-hook.sh: a failed delivery exits 1" 1 "$rc"
  expect_has "  says NOT sent" "NOT sent" "$out"
  expect_not_has "  and still does not print the URL" "very-secret-topic-123" "$out"

  ah env "${ntfy_env[@]}" "$AH" --test --file "$WORK/lr/quiet.log"
  expect_eq "alert-hook.sh --test sends even when the logs are quiet" 1 "$(printf '%s' "$alog" | grep -c '^curl')"
  expect_has "  and is labelled as a test" "TEST alert" "$alog"

  # Limits: 25 server errors alert at the default 20, not at 30.
  {
    i=0; while [ $i -lt 25 ]; do echo '{"level":"error","event":"request","method":"GET","path":"/api/x","status":500,"ms":5}'; i=$((i + 1)); done
  } > "$WORK/lr/errors.log"
  ah env "${ntfy_env[@]}" "$AH" --file "$WORK/lr/errors.log"
  expect_has "alert-hook.sh alerts above ALERT_5XX_MAX (default 20)" "server errors: 25 (limit 20)" "$alog"
  ah env "${ntfy_env[@]}" ALERT_5XX_MAX=30 "$AH" --file "$WORK/lr/errors.log"
  expect_eq "  not when the limit is raised" "" "$alog"

  ah env "${ntfy_env[@]}" "$AH" --file "$WORK/lr/missing.log"
  expect_eq "alert-hook.sh: unreadable logs exit 3 and send nothing" "3|" "$rc|$alog"

  base_env  # a clean .env for load_config (earlier sections rewrote it)
  # E-mail goes through the backend image's mail tool (the one configured sender), subject/body via env.
  ah env ALERT_HOOK=email ALERT_EMAIL_TO=owner@example.org SMTP_HOST=smtp.example.org SMTP_USER=u SMTP_PASS=Zq7-never-print-9x \
    MAIL_FROM=login@example.com "$AH" --file "$WORK/lr/noisy.log"
  expect_eq "alert-hook.sh email: sends (exit 0)" 0 "$rc"
  expect_has "  through the backend's mail tool in --alert mode" "run --rm --no-deps -T -e ALERT_SUBJECT -e ALERT_BODY backend node /app/mail-test.mjs owner@example.org --alert" "$alog"
  expect_has "  with a subject naming the recovery client" "Recovery client burst" "$(cat "$ALERT_LOG.subject")"
  expect_has "  and the counts in the body" "burst(s)" "$(cat "$ALERT_LOG.body")"
  # A distinctive value: the old two-letter 'pw' also matched the random mktemp directory name now and then.
  expect_not_has "  the SMTP password is never passed or printed" "Zq7-never-print-9x" "$(printf '%s' "$alog" | sed 's/mail-test//g; s/--no-deps//g; s/ALERT//g')"
  ah env ALERT_HOOK=email ALERT_EMAIL_TO=owner@example.org SMTP_HOST=smtp.example.org SMTP_USER=u SMTP_PASS=Zq7-never-print-9x \
    MAIL_FROM=login@example.com DOCKER_STUB_RC=1 "$AH" --file "$WORK/lr/noisy.log"
  expect_eq "alert-hook.sh email: a failed send exits 1" 1 "$rc"
  expect_has "  and points at mail-test.sh" "mail-test.sh" "$out"

  # Not installed anywhere: examples only, and no script references them for installation.
  ls "$SCRIPTS/../systemd/examples/" > "$WORK/examples.txt"
  expect_has "the alert timer is shipped as an example only" "travelmap-alert.timer.example" "$(cat "$WORK/examples.txt")"
  expect_eq "  no script installs it" "" "$(grep -ln 'travelmap-alert' "$SCRIPTS"/*.sh | grep -v 'alert-hook.sh' || true)"
  expect_eq "  and the Daily systemd dir has no alert unit to be picked up by a timer script" "" "$(find "$SCRIPTS/../systemd" -maxdepth 1 -iname '*alert*' -print)"
  expect_has "SELF-HOSTING.md documents the recovery client alert" "Recovery client alert" "$selfhost_doc"
  expect_has "  and the thresholds" "RECOVERY_ALERT_THRESHOLD" "$selfhost_doc"
  expect_has "  and that no script installs the timer" "No script installs them" "$selfhost_doc"
  # shellcheck disable=SC2016  # the literal ${...} of the compose file is what is checked
  expect_has "compose passes RECOVERY_ALERT_THRESHOLD to the backend" 'RECOVERY_ALERT_THRESHOLD: ${RECOVERY_ALERT_THRESHOLD:-}' "$compose_txt"
  expect_has ".env.example documents RECOVERY_ALERT_WINDOW_MIN and the hook (off by default)" "ALERT_HOOK=off" "$envex"
fi

# smoke.sh is meant to run from a laptop (--public-only) and macOS ships bash 3.2: nothing it sources may need bash 4+.
for f in smoke.sh lib/common.sh lib/checks.sh; do
  # shellcheck disable=SC2016  # the patterns are literal text of the scripts
  bash4="$(grep -nE 'mapfile|readarray|declare -A|local -A|\$\{[A-Za-z_]+(,,|\^\^)\}' "$SCRIPTS/$f" || true)"
  expect_eq "$f uses no bash 4+ feature (macOS has bash 3.2)" "" "$bash4"
done

# --- OBS-02: logs-report.sh summarises the backend JSON logs from a file or stdin, without PII ----------
if command -v jq >/dev/null 2>&1; then
  LOGFIX="$HERE/fixtures/backend-logs.txt"
  out="$("$SCRIPTS/logs-report.sh" "$LOGFIX" 2>&1)"; rc=$?
  expect_eq "logs-report: a fixture file gives a report (exit 0)" 0 "$rc"
  expect_has "  counts the JSON lines and ignores the rest" "JSON lines read: 11, http.request lines: 6" "$out"
  expect_has "  5xx by route and status" "1	POST /api/trips 500" "$out"
  expect_has "  the other 5xx too" "1	POST /api/trips 503" "$out"
  expect_has "  429 by route" "1	POST /api/email-verify/verify" "$out"
  expect_has "  401 by route" "1	GET /api/users/me 401" "$out"
  expect_has "  jwt rejections grouped by reason" "2	token expired" "$out"
  expect_has "  rate limit by policy and bucket kind" "1	otp-verify / ip" "$out"
  expect_has "  store errors counted" "ratelimit.store_error lines: 1" "$out"
  expect_has "  slowest route first by p95 (n, p50, p95, max)" "2	12	480	480	GET /api/trips/:id" "$out"
  expect_not_has "  never prints an e-mail address" "leaky.person@example.test" "$out"
  expect_not_has "  never prints a token" "eyJhbGci" "$out"
  expect_not_has "  never prints a request id" "11111111-aaaa" "$out"
  expect_has "  the scrubbed reason is still counted" "bad audience for [email] [jwt]" "$out"
  out2="$("$SCRIPTS/logs-report.sh" - < "$LOGFIX" 2>&1)"
  expect_eq "logs-report: stdin gives the same report as the file" "$out" "$out2"
  expect_has "logs-report: a missing file is an error" "cannot read" "$("$SCRIPTS/logs-report.sh" "$WORK/nope.log" 2>&1)"
  expect_has "logs-report: an unknown option is an error" "unknown option" "$("$SCRIPTS/logs-report.sh" --nope 2>&1)"
  expect_has "logs-report: a bad --since is refused" "is not a duration" "$("$SCRIPTS/logs-report.sh" --since 'x;y' 2>&1)"
  expect_has "logs-report --help documents the file argument" "backend.log" "$("$SCRIPTS/logs-report.sh" --help 2>&1)"
  : > "$WORK/empty.log"
  expect_has "logs-report: an empty log says none, not an error" "  none" "$("$SCRIPTS/logs-report.sh" "$WORK/empty.log" 2>&1)"
else
  printf 'skip logs-report tests (no jq)\n'
fi
expect_has "status.sh mentions logs-report.sh" "./scripts/logs-report.sh" "$(cat "$SCRIPTS/status.sh")"

# --- RESILIENCE-02: backup health warnings in status.sh (backup_health_report) --------------------------
bh() { # AGE_HOURS|none REMOTE [max] -> report text; sets rc
  local age="$1" remote="$2" dir="$WORK/bh"
  rm -rf "$dir"; mkdir -p "$dir"
  if [ "$age" != none ]; then
    mkdir "$dir/20260101-030000"
    touch -d "$age hours ago" "$dir/20260101-030000"
  fi
  out="$( (
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"
    # shellcheck source=SCRIPTDIR/../scripts/lib/checks.sh
    . "$SCRIPTS/lib/checks.sh"
    export BACKUP_RCLONE_REMOTE="$remote"
    export BACKUP_AGE_RECIPIENTS_FILE="${BH_RCP-$WORK/recipients.txt}"
    backup_health_report "$dir" ${3:+"$3"}
  ) 2>&1 )"; rc=$?
}
bh 3 "gdrive:tm"
expect_eq "backup health: fresh backup and a remote is never a failure" 0 "$rc"
expect_has "  fresh backup is OK" "[ OK ] last backup 20260101-030000 (3h ago)" "$out"
expect_has "  remote configured is OK" "off-site copy configured" "$out"
case "$out" in *WARN*) t_fail "backup health: no warning when all is well" ;; *) t_ok "backup health: no warning when all is well" ;; esac
case "$out" in *gdrive*) t_fail "backup health: never prints the remote value" ;; *) t_ok "backup health: never prints the remote value" ;; esac
bh 3 ""
expect_has "backup health: unset BACKUP_RCLONE_REMOTE warns" "[WARN] no off-site backup (BACKUP_RCLONE_REMOTE is empty)" "$out"
expect_has "  with the exact remedy" "rclone config   then set BACKUP_RCLONE_REMOTE=<remote>:travelmap-backups in .env   then ./scripts/backup.sh" "$out"
expect_eq "  and it is only a warning (exit 0)" 0 "$rc"
bh 35 "gdrive:tm"
expect_has "backup health: 35 h old is still OK (limit 36 h)" "[ OK ] last backup" "$out"
bh 37 "gdrive:tm"
expect_has "backup health: 37 h old warns" "[WARN] last backup 20260101-030000 is 37h old (limit 36h)" "$out"
expect_has "  with the exact remedy" "Fix: ./scripts/backup.sh   then   ./scripts/backup-timer.sh status" "$out"
bh 37 "gdrive:tm" 48
expect_has "backup health: a 48 h limit accepts 37 h" "[ OK ] last backup" "$out"
bh none "gdrive:tm"
expect_has "backup health: no backup at all warns with the commands" "[WARN] no backups yet. Fix: ./scripts/backup.sh   and   ./scripts/backup-timer.sh install" "$out"
# OPS-02: status.sh says whether backups are encrypted, with the same checks backup.sh makes.
bh 3 "gdrive:tm"
expect_has "backup health: a recipients file with an age1 key is OK" "[ OK ] backups encrypted with age" "$out"
BH_RCP="" bh 3 "gdrive:tm"
expect_has "backup health: empty BACKUP_AGE_RECIPIENTS_FILE warns that backups are not encrypted" "[WARN] backups are NOT encrypted (BACKUP_AGE_RECIPIENTS_FILE is empty)" "$out"
expect_has "  with the runbook" "docs/security/backups-cifrados.md" "$out"
expect_eq "  and it is only a warning (exit 0)" 0 "$rc"
BH_RCP="$WORK/missing.txt" bh 3 "gdrive:tm"
expect_has "backup health: a missing recipients file warns that no backup will be made" "is not a readable file: backup.sh makes NO backup" "$out"
printf 'AGE-SECRET-KEY-1NOTAREALKEY\n' > "$WORK/bh-private.txt"
BH_RCP="$WORK/bh-private.txt" bh 3 "gdrive:tm"
expect_has "backup health: a private key in the recipients file warns" "holds an age PRIVATE key" "$out"
expect_not_has "  and never prints the key" "NOTAREALKEY" "$out"
printf 'not a key\n' > "$WORK/bh-nokey.txt"
BH_RCP="$WORK/bh-nokey.txt" bh 3 "gdrive:tm"
expect_has "backup health: a recipients file without age1 warns" "holds no age public key" "$out"
# A3: the admin section describes the tailnet-only listener, not the old header gate on the public name.
admin_doc="$(cat "$HERE/../../../docs/SELF-HOSTING.md")"
expect_not_has "SELF-HOSTING.md no longer sends anyone to the console on the public URL" "https://<PUBLIC_HOST>/auth/admin/" "$admin_doc"
expect_not_has "SELF-HOSTING.md no longer offers the master account console on the public URL" "https://<PUBLIC_HOST>/auth/realms/master/account" "$admin_doc"
expect_not_has "SELF-HOSTING.md no longer describes a header-gated route on the public name" "header-gated one of option A" "$admin_doc"
expect_has "SELF-HOSTING.md gives the tailnet console URL" "https://<PUBLIC_HOST>:9443/auth/admin/" "$admin_doc"
expect_has "SELF-HOSTING.md gives the tailscale serve command for the listener" "sudo tailscale serve --bg --https=9443 http://127.0.0.1:28082" "$admin_doc"
expect_has "SELF-HOSTING.md sets the master Frontend URL" "attributes.frontendUrl=https://<PUBLIC_HOST>:9443/auth" "$admin_doc"
expect_has "SELF-HOSTING.md points to the master MFA runbook" "docs/security/mfa-master-realm.md" "$admin_doc"
if [ -f "$HERE/../../../docs/security/mfa-master-realm.md" ]; then t_ok "docs/security/mfa-master-realm.md exists"; else t_fail "docs/security/mfa-master-realm.md exists"; fi
mfa_doc="$(cat "$HERE/../../../docs/security/mfa-master-realm.md" 2>/dev/null)"
for want in MASTER_MFA_FLOW_ENABLED MASTER_BROWSER_FLOW_VERSION master-browser-passkey-v2 "kcadm.sh update realms/master -s browserFlow=master-browser-passkey" "https://<PUBLIC_HOST>:9443/auth/admin/"; do
  expect_has "mfa-master-realm.md mentions $want" "$want" "$mfa_doc"
done
# OPS-02 / M3: the setting is documented where an operator looks for it.
envex="$(cat "$HERE/../.env.example")"
expect_eq ".env.example: BACKUP_AGE_RECIPIENTS_FILE is written out, empty by default (plaintext, local only)" 1 \
  "$(grep -c '^BACKUP_AGE_RECIPIENTS_FILE=$' <<<"$envex")"
expect_has ".env.example: gives the recommended recipients path" "/etc/travelmap/backup-recipients.txt" "$envex"
expect_has ".env.example: documents BACKUP_OFFSITE_KEEP" "# BACKUP_OFFSITE_KEEP=14" "$envex"
expect_not_has ".env.example: no longer says the off-site copy is not rotated" "does NOT rotate the off-site copy" "$envex"
expect_has "root .env.example points to the self-hosting settings" "BACKUP_AGE_RECIPIENTS_FILE" "$(cat "$HERE/../../../.env.example")"
selfhost_doc="$(cat "$HERE/../../../docs/SELF-HOSTING.md")"
expect_has "SELF-HOSTING.md documents BACKUP_AGE_RECIPIENTS_FILE" "BACKUP_AGE_RECIPIENTS_FILE=/etc/travelmap/backup-recipients.txt" "$selfhost_doc"
expect_has "SELF-HOSTING.md links the encrypted backups runbook" "docs/security/backups-cifrados.md" "$selfhost_doc"
expect_has "SELF-HOSTING.md restores with --identity" "--identity -" "$selfhost_doc"
expect_not_has "SELF-HOSTING.md no longer says the off-site copy is not rotated" "is **not** rotated by this script" "$selfhost_doc"
expect_not_has "compose no longer says the ledger is never in a backup" "never rotated, never in a backup" "$(cat "$HERE/../docker-compose.prod.yml")"
# shellcheck disable=SC2016  # the literal $BACKUP_DIR is the text status.sh must contain
expect_has "status.sh uses backup_health_report" 'backup_health_report "$BACKUP_DIR"' "$(cat "$SCRIPTS/status.sh")"

# --- RESILIENCE-03: healthcheck-ping.sh against a stub curl (no network) ---------------------------------
HC="$SCRIPTS/healthcheck-ping.sh"
mkdir -p "$WORK/hbin"
cat > "$WORK/hbin/curl" <<'EOF'
#!/usr/bin/env bash
echo "curl $*" >> "$HC_LOG"
last="${*: -1}"
case "$last" in
  https://ping.example.net/*) [ "${HC_PING_RC:-0}" = 0 ] || exit 22 ;;
  *) printf '%s' "${HC_SITE_CODE:-200}" ;;
esac
EOF
chmod +x "$WORK/hbin/curl"
export HC_LOG="$WORK/hc.log"
HC_SECRET="https://ping.example.net/super-secret-uuid-123"
hc() { : > "$HC_LOG"; out="$(env -u HEALTHCHECK_PING_URL PATH="$WORK/hbin:$PATH" NO_COLOR=1 "$@" 2>&1)"; rc=$?; hlog="$(cat "$HC_LOG")"; }
printf 'HOST_MODE=single-host\nPUBLIC_HOST=trip.example.test\n' > "$WORK/hc.env"; chmod 600 "$WORK/hc.env"
hc env SELFHOST_ENV_FILE="$WORK/hc.env" "$HC"
expect_eq "healthcheck: no ping URL, healthy site exits 0" 0 "$rc"
expect_has "  says it only checks" "nothing will be pinged" "$out"
expect_has "  checks the public API through its public URL" "/health/ready" "$hlog"
expect_has "  on the configured host" "trip.example.test" "$hlog"
hc env SELFHOST_ENV_FILE="$WORK/hc.env" HC_SITE_CODE=000 "$HC"
expect_eq "healthcheck: no ping URL, dead site exits 1" 1 "$rc"
expect_has "  explains 000" "000 = no connection" "$out"
hc env SELFHOST_ENV_FILE="$WORK/hc.env" "HEALTHCHECK_PING_URL=$HC_SECRET" "$HC"
expect_eq "healthcheck: healthy site pings success (exit 0)" 0 "$rc"
expect_has "  GETs the plain ping URL" "$HC_SECRET" "$hlog"
case "$hlog" in *"$HC_SECRET/fail"*) t_fail "healthcheck: no /fail ping when healthy" ;; *) t_ok "healthcheck: no /fail ping when healthy" ;; esac
case "$out" in *super-secret*) t_fail "healthcheck: never prints the ping URL" ;; *) t_ok "healthcheck: never prints the ping URL" ;; esac
expect_has "  shows only the host" "pinged success to ping.example.net" "$out"
hc env SELFHOST_ENV_FILE="$WORK/hc.env" "HEALTHCHECK_PING_URL=$HC_SECRET" HC_SITE_CODE=503 "$HC"
expect_eq "healthcheck: unhealthy site exits 1" 1 "$rc"
expect_has "  pings the /fail URL" "$HC_SECRET/fail" "$hlog"
case "$out" in *super-secret*) t_fail "healthcheck: failure output never prints the ping URL" ;; *) t_ok "healthcheck: failure output never prints the ping URL" ;; esac
hc env SELFHOST_ENV_FILE="$WORK/hc.env" "HEALTHCHECK_PING_URL=$HC_SECRET" "HEALTHCHECK_FAIL_SUFFIX=?status=down" HC_SITE_CODE=503 "$HC"
expect_has "healthcheck: the failure suffix is configurable (Uptime Kuma push)" "$HC_SECRET?status=down" "$hlog"
hc env SELFHOST_ENV_FILE="$WORK/hc.env" "HEALTHCHECK_PING_URL=$HC_SECRET" HC_PING_RC=1 "$HC"
expect_eq "healthcheck: healthy site but undeliverable ping exits 3" 3 "$rc"
case "$out" in *super-secret*) t_fail "healthcheck: delivery failure never prints the URL" ;; *) t_ok "healthcheck: delivery failure never prints the URL" ;; esac
hc env SELFHOST_ENV_FILE="$WORK/hc.env" "HEALTHCHECK_PING_URL=$HC_SECRET" "$HC" --dry-run
expect_eq "healthcheck --dry-run: pings nothing" 0 "$(printf '%s' "$hlog" | grep -c 'ping.example.net')"
expect_has "  but says what it would do" "[dry-run] would ping success to ping.example.net" "$out"
hc env SELFHOST_ENV_FILE="$WORK/hc.env" "HEALTHCHECK_PING_URL=$HC_SECRET" "$HC" --check-only
expect_eq "healthcheck --check-only: pings nothing" 0 "$(printf '%s' "$hlog" | grep -c 'ping.example.net')"
hc env SELFHOST_ENV_FILE="$WORK/hc.env" "HEALTHCHECK_PING_URL=not-a-url" "$HC"
expect_eq "healthcheck: a bad ping URL exits 2" 2 "$rc"
hc env SELFHOST_ENV_FILE="$WORK/hc.env" "HEALTHCHECK_URL=https://custom.example.test/up" "$HC"
expect_has "healthcheck: HEALTHCHECK_URL overrides the target" "https://custom.example.test/up" "$hlog"
expect_eq "healthcheck: every curl call has --max-time" 0 "$(grep -vc -- '--max-time' "$HC_LOG")"
for f in "$HERE"/../systemd/examples/travelmap-healthcheck.*.example; do
  expect_has "$(basename "$f") is marked as an example that no script installs" "EXAMPLE ONLY" "$(cat "$f")"
done
expect_has "healthcheck example service runs the script" "scripts/healthcheck-ping.sh" "$(cat "$HERE/../systemd/examples/travelmap-healthcheck.service.example")"
if grep -rnE 'hc-ping\.com/[0-9a-f-]{20,}' "$HERE/../.." "$HERE/../../../docs" >/dev/null 2>&1; then t_fail "no real monitor URL committed"; else t_ok "no real monitor URL committed"; fi

# --- OPS-03: third-party images pinned by digest (scripts/pin-image-digests.sh) ----------------------------
PIN="$SCRIPTS/pin-image-digests.sh"
out="$("$PIN" --check 2>&1)"; rc=$?
expect_eq "pin --check: every third-party image of the kit is pinned or listed in image-digests.pending" 0 "$rc"
expect_has "  and says how many are pending" "every third-party image" "$out"
PIN_N=0
pin_fixture() { # copy the scanned files and the pending list into a fresh $PD
  PIN_N=$((PIN_N + 1)); PD="$WORK/pin$PIN_N"
  mkdir -p "$PD/tests" "$PD/backend" "$PD/frontend" "$PD/keycloak"
  for f in docker-compose.prod.yml docker-compose.frontend.yml tests/compose.test.yml backend/Dockerfile frontend/Dockerfile keycloak/Dockerfile image-digests.pending; do
    cp "$HERE/../$f" "$PD/$f"
  done
  # What CI runs, as a repository root of its own (PIN_REPO_ROOT): every workflow, the scanned CI scripts,
  # and a test fixture that mentions images but is never rewritten.
  mkdir -p "$PD/_repo/.github/workflows" "$PD/_repo/scripts/ci"
  cp "$HERE"/../../../.github/workflows/*.yml "$PD/_repo/.github/workflows/"
  for f in keycloak-flow.sh registration-stack.sh docker-pull-retry.test.sh; do cp "$HERE/../../../scripts/ci/$f" "$PD/_repo/scripts/ci/"; done
  # The real files may already be pinned (the owner ran --write). Every case below starts from tags only, as
  # before that run: strip the digests of the scanned copies and list every reference as pending again.
  for f in docker-compose.prod.yml docker-compose.frontend.yml tests/compose.test.yml backend/Dockerfile frontend/Dockerfile keycloak/Dockerfile \
    _repo/.github/workflows/ci.yml _repo/.github/workflows/release-images.yml _repo/scripts/ci/keycloak-flow.sh _repo/scripts/ci/registration-stack.sh; do
    sed -i -E 's/@sha256:[0-9a-f]{64}//g' "$PD/$f"
  done
  { grep '^#' "$PD/image-digests.pending"; PIN_ROOT="$PD" PIN_REPO_ROOT="$PD/_repo" "$PIN" --list | cut -f2 | sort -u; } > "$PD/image-digests.pending.new"
  mv "$PD/image-digests.pending.new" "$PD/image-digests.pending"
  export PIN_REPO_ROOT="$PD/_repo"
}
pin_fixture
expect_has "pin --list: finds the Caddy default of the production compose" "docker-compose.prod.yml:" "$(PIN_ROOT="$PD" "$PIN" --list | grep 'caddy:')"
expect_has "pin --list: finds the BuildKit frontend of a Dockerfile (# syntax=)" "keycloak/Dockerfile:1	docker/dockerfile:" "$(PIN_ROOT="$PD" "$PIN" --list)"
expect_eq "pin --list: our own :local images are not third-party" 0 "$(PIN_ROOT="$PD" "$PIN" --list | grep -c ':local')"
pin_listed="$(PIN_ROOT="$PD" "$PIN" --list)"
expect_has "pin --list: finds the Postgres service of the CI workflow" ".github/workflows/ci.yml:" "$(grep 'postgres:16.16-alpine' <<<"$pin_listed")"
expect_has "pin --list: finds the BuildKit image of the release builder" ".github/workflows/release-images.yml:" "$(grep 'moby/buildkit:' <<<"$pin_listed")"
expect_has "pin --list: finds the Keycloak and Mailpit images of scripts/ci/keycloak-flow.sh" "scripts/ci/keycloak-flow.sh:" "$(grep 'mailpit:' <<<"$pin_listed")"
expect_has "pin --list: finds the Postgres image of scripts/ci/registration-stack.sh" "scripts/ci/registration-stack.sh:" "$pin_listed"
expect_eq "pin --list: GitHub expressions and env that are not images are skipped" 0 "$(grep -cE '\$\{\{|docker-images' <<<"$pin_listed")"
printf '  redis:\n    image: docker.io/library/redis:7-alpine\n' >> "$PD/tests/compose.test.yml"
out="$(PIN_ROOT="$PD" "$PIN" --check 2>&1)"; rc=$?
expect_eq "pin --check: a new image referenced by tag only fails" 1 "$rc"
expect_has "  naming the image and the file" "docker.io/library/redis:7-alpine (tests/compose.test.yml:" "$out"
printf 'FROM public.ecr.aws/docker/library/alpine:3.22 AS extra\nFROM extra\n' >> "$PD/backend/Dockerfile"
expect_has "pin --check: a literal FROM by tag only fails too" "alpine:3.22 (backend/Dockerfile:" "$(PIN_ROOT="$PD" "$PIN" --check 2>&1)"
pin_fixture
printf '  extra:\n    runs-on: ubuntu-latest\n    services:\n      redis:\n        image: redis:7-alpine\n' >> "$PD/_repo/.github/workflows/ci.yml"
out="$(PIN_ROOT="$PD" "$PIN" --check 2>&1)"; rc=$?
expect_eq "pin --check: a CI service image by tag only fails" 1 "$rc"
expect_has "  naming the workflow" "redis:7-alpine (.github/workflows/ci.yml:" "$out"
pin_fixture
printf 'jobs:\n  x:\n    runs-on: ubuntu-latest\n    container: node:22\n    steps:\n      - uses: docker://alpine:3.22\n' > "$PD/_repo/.github/workflows/new.yml"
out="$(PIN_ROOT="$PD" "$PIN" --check 2>&1)"; rc=$?
expect_eq "pin --check: a job container and a docker:// step by tag only fail, in a new workflow too" 1 "$rc"
expect_has "  (container)" "node:22 (.github/workflows/new.yml:4)" "$out"
expect_has "  (docker:// step)" "alpine:3.22 (.github/workflows/new.yml:6)" "$out"
pin_fixture
sed -i 's|^MAILPIT_IMAGE=.*|MAILPIT_IMAGE="ghcr.io/axllent/mailpit:v1.99"|' "$PD/_repo/scripts/ci/keycloak-flow.sh"
out="$(PIN_ROOT="$PD" "$PIN" --check 2>&1)"; rc=$?
expect_eq "pin --check: a CI script image by tag only fails (and the old pending line is stale)" 1 "$rc"
expect_has "  naming the script" "ghcr.io/axllent/mailpit:v1.99 (scripts/ci/keycloak-flow.sh:" "$out"
pin_fixture
printf 'example.org/gone/image:1\n' >> "$PD/image-digests.pending"
out="$(PIN_ROOT="$PD" "$PIN" --check 2>&1)"; rc=$?
expect_eq "pin --check: a stale line in image-digests.pending fails" 1 "$rc"
expect_has "  and names it" "stale line in image-digests.pending: example.org/gone/image:1" "$out"
pin_fixture
cat > "$WORK/fake-resolve" <<'EOF'
#!/usr/bin/env bash
# Fake resolver: a stable sha256 per reference, no network.
printf 'sha256:%s\n' "$(printf '%s' "$1" | sha256sum | cut -d' ' -f1)"
EOF
chmod +x "$WORK/fake-resolve"
out="$(PIN_ROOT="$PD" PIN_RESOLVE_CMD="$WORK/fake-resolve" "$PIN" --write 2>&1)"; rc=$?
expect_eq "pin --write: resolves and pins every tag-only image" 0 "$rc"
caddy_digest="sha256:$(printf '%s' public.ecr.aws/docker/library/caddy:2.11-alpine | sha256sum | cut -d' ' -f1)"
expect_has "  the compose default keeps the tag and gains the digest" "\${CADDY_IMAGE:-public.ecr.aws/docker/library/caddy:2.11-alpine@$caddy_digest}" "$(cat "$PD/docker-compose.prod.yml")"
expect_has "  the Dockerfile ARG too" "ARG CADDY_IMAGE=public.ecr.aws/docker/library/caddy:2.11-alpine@$caddy_digest" "$(cat "$PD/frontend/Dockerfile")"
expect_has "  and the # syntax= frontend" "# syntax=docker/dockerfile:1.7@sha256:" "$(head -1 "$PD/keycloak/Dockerfile")"
expect_has "  the CI Postgres service" "image: public.ecr.aws/docker/library/postgres:16.16-alpine@sha256:" "$(cat "$PD/_repo/.github/workflows/ci.yml")"
expect_has "  the BuildKit image of the release builder" "BUILDKIT_IMAGE: moby/buildkit:buildx-stable-1@sha256:" "$(cat "$PD/_repo/.github/workflows/release-images.yml")"
expect_has "  the Keycloak image of scripts/ci/keycloak-flow.sh" 'KC_IMAGE="quay.io/keycloak/keycloak:26.8.1@sha256:' "$(cat "$PD/_repo/scripts/ci/keycloak-flow.sh")"
expect_eq "  a test fixture that only mentions an image is left alone" "" "$(diff "$HERE/../../../scripts/ci/docker-pull-retry.test.sh" "$PD/_repo/scripts/ci/docker-pull-retry.test.sh")"
expect_eq "  local-real-stack.sh still reads the Keycloak version (tag, without the digest)" "26.8.1" "$(
  REPO="$PD/_repo"; eval "$(grep '^KC_VERSION=' "$HERE/../../../scripts/ci/local-real-stack.sh")"; printf '%s' "$KC_VERSION")"
expect_eq "  the release builder still parses as YAML" "ok" "$(python3 -I -c 'import sys, yaml; yaml.safe_load(open(sys.argv[1])); print("ok")' "$PD/_repo/.github/workflows/release-images.yml")"
expect_eq "  image-digests.pending keeps only its comments" 0 "$(grep -cvE '^[[:space:]]*(#|$)' "$PD/image-digests.pending")"
expect_eq "  every listed reference now carries a digest" 0 "$(PIN_ROOT="$PD" "$PIN" --list | cut -f2 | grep -cv '@sha256:[0-9a-f]\{64\}$')"
expect_eq "  the compose files are still valid YAML with the same services" "ok" "$(python3 -I - "$PD" "$HERE/.." <<'PY'
import sys, yaml
a, b = sys.argv[1], sys.argv[2]
for f in ("docker-compose.prod.yml", "docker-compose.frontend.yml", "tests/compose.test.yml"):
    x, y = yaml.safe_load(open(f"{a}/{f}")), yaml.safe_load(open(f"{b}/{f}"))
    assert sorted(x["services"]) == sorted(y["services"]), f
print("ok")
PY
)"
changed="$({ for f in docker-compose.prod.yml docker-compose.frontend.yml tests/compose.test.yml backend/Dockerfile frontend/Dockerfile keycloak/Dockerfile; do diff "$HERE/../$f" "$PD/$f"; done
  for f in .github/workflows/ci.yml .github/workflows/release-images.yml scripts/ci/keycloak-flow.sh scripts/ci/registration-stack.sh; do diff "$HERE/../../../$f" "$PD/_repo/$f"; done; } | grep '^>' || true)"
expect_eq "  the diff touches only image references" 0 "$(printf '%s\n' "$changed" | grep -v '^$' | grep -cv '@sha256:')"
before="$(cat "$PD/docker-compose.prod.yml")"
PIN_ROOT="$PD" PIN_RESOLVE_CMD="$WORK/fake-resolve" "$PIN" --write >/dev/null 2>&1
expect_eq "pin --write twice: the second run changes nothing (no double digest)" "$before" "$(cat "$PD/docker-compose.prod.yml")"
cat > "$WORK/fake-resolve2" <<'EOF'
#!/usr/bin/env bash
printf 'sha256:%064d\n' 7
EOF
chmod +x "$WORK/fake-resolve2"
PIN_ROOT="$PD" PIN_RESOLVE_CMD="$WORK/fake-resolve2" "$PIN" --refresh >/dev/null 2>&1
expect_has "pin --refresh: re-resolves a pinned tag and replaces its digest" "postgres:16-alpine@sha256:$(printf '%064d' 7)}" "$(cat "$PD/docker-compose.prod.yml")"
expect_eq "  without leaving the old digest behind" 0 "$(grep -c 'postgres:16-alpine@sha256:[0-9a-f]*@' "$PD/docker-compose.prod.yml")"
pin_fixture
cat > "$WORK/bad-resolve" <<'EOF'
#!/usr/bin/env bash
case "$1" in *keycloak*) echo "unauthorized" ;; *) printf 'sha256:%064d\n' 1 ;; esac
EOF
chmod +x "$WORK/bad-resolve"
before="$(cat "$PD/docker-compose.prod.yml")"
out="$(PIN_ROOT="$PD" PIN_RESOLVE_CMD="$WORK/bad-resolve" "$PIN" --write 2>&1)"; rc=$?
expect_eq "pin --write: a reference that does not resolve to a digest fails" 1 "$rc"
expect_eq "  and nothing is written (all or nothing)" "$before" "$(cat "$PD/docker-compose.prod.yml")"

# --- OPS-01/OPS-03: releases built on GitHub, deployed here by digest (deploy-release.sh) ------------------
FBA="$SCRIPTS/frontend-build-args.sh"
out="$(env -i PATH="$PATH" "$FBA")"
expect_has "frontend-build-args: compose defaults from an empty environment" "VITE_FEATURE_TODAY=true" "$out"
# shellcheck disable=SC2016  # the literal ${CADDY_IMAGE:-...} text of the compose file
expect_has "  the base image is the compose default too" "CADDY_IMAGE=$(sed -n 's/^        CADDY_IMAGE: \${CADDY_IMAGE:-\(.*\)}$/\1/p' "$HERE/../docker-compose.frontend.yml")" "$out"
expect_eq "  the commit is not a setting (APP_COMMIT left out)" 0 "$(printf '%s\n' "$out" | grep -c '^APP_COMMIT=')"
expect_has "frontend-build-args: a setting of this server changes the arg" "VITE_FEATURE_TODAY=false" "$(env -i PATH="$PATH" FEATURE_TODAY=false "$FBA")"
expect_has "  an empty setting falls back to the default (like :- in compose)" "VITE_FEATURE_TODAY=true" "$(env -i PATH="$PATH" FEATURE_TODAY= "$FBA")"

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  base_env; sed -i 's/^APP_DB_PASSWORD=$/APP_DB_PASSWORD=test-only/' "$WORK/.env"
  rel_images="$(
    d0="$(printf '%063d' 0)"
    export FRONTEND_MODE=selfhost BACKEND_IMAGE="ghcr.io/o/travelmap-backend@sha256:${d0}1" \
      BACKEND_TOOLS_IMAGE="ghcr.io/o/travelmap-backend-tools@sha256:${d0}2" \
      KEYCLOAK_IMAGE="ghcr.io/o/travelmap-keycloak@sha256:${d0}3" PROXY_IMAGE="ghcr.io/o/travelmap-proxy@sha256:${d0}4"
    # shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
    . "$SCRIPTS/lib/common.sh"; load_config >/dev/null
    COMPOSE_PROFILES="${COMPOSE_PROFILES:+$COMPOSE_PROFILES,}tools" compose config --format json | python3 -c '
import json, sys
s = json.load(sys.stdin)["services"]
print(" ".join(s[k]["image"].split("@sha256:")[1][-1] + ":" + k if k in s else "missing:" + k for k in ("backend", "migrate", "keycloak", "proxy")))'
  )"
  expect_eq "compose: BACKEND_IMAGE, BACKEND_TOOLS_IMAGE, KEYCLOAK_IMAGE and PROXY_IMAGE replace the local builds" "1:backend 2:migrate 3:keycloak 4:proxy" "$rel_images"
else
  printf 'skip release image compose check (no docker compose CLI)\n'
fi

DR="$SCRIPTS/deploy-release.sh"
HEAD_SHA="$(git -C "$HERE/../../.." rev-parse HEAD)"
PARENT_SHA="$(git -C "$HERE/../../.." rev-parse HEAD~1)"
mkdir -p "$WORK/rel"
manifest() { # <file> <commit> [extra line] -> a well-formed manifest for prefix ghcr.io/owner/travelmap-
  {
    printf 'RELEASE_COMMIT=%s\n' "$2"
    printf 'BACKEND_IMAGE=ghcr.io/owner/travelmap-backend@sha256:%064d\n' 1
    printf 'BACKEND_TOOLS_IMAGE=ghcr.io/owner/travelmap-backend-tools@sha256:%064d\n' 2
    printf 'KEYCLOAK_IMAGE=ghcr.io/owner/travelmap-keycloak@sha256:%064d\n' 3
    printf 'PROXY_IMAGE=ghcr.io/owner/travelmap-proxy@sha256:%064d\n' 4
    printf 'FRONTEND_BUILD_ARGS=%s\n' "$(env -i PATH="$PATH" "$FBA" | paste -sd ';' -)"
    [ -z "${3:-}" ] || printf '%s\n' "$3"
  } > "$1"
}
dr() { out="$(env RELEASE_MAIN_REF="${RMR:-HEAD}" RELEASE_STATE_DIR="$WORK/rel/state" RELEASE_SPOOL_DIR="$WORK/rel/spool" "$@" 2>&1)"; rc=$?; }
base_env
manifest "$WORK/rel/ok.env" "$HEAD_SHA"
dr "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release: off (exit 1) while RELEASE_IMAGE_PREFIX is not set" 1 "$rc"
expect_has "  and says so" "RELEASE_IMAGE_PREFIX is not set" "$out"
printf 'RELEASE_IMAGE_PREFIX=ghcr.io/owner/travelmap-\n' >> "$WORK/.env"
dr "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release --validate: a manifest of main, pinned by digest, at the checkout commit passes" 0 "$rc"
expect_has "  and says what it checked" "pinned by digest" "$out"
dr_bad() { # <label> <expected message> <manifest file>
  dr "$DR" --validate "$3"
  expect_eq "deploy-release --validate refuses $1" 1 "$rc"
  expect_has "  ($1)" "$2" "$out"
}
manifest "$WORK/rel/m.env" "$HEAD_SHA"; sed -i "s|^BACKEND_IMAGE=.*|BACKEND_IMAGE=ghcr.io/owner/travelmap-backend:latest|" "$WORK/rel/m.env"
dr_bad "an image by tag" "is not ghcr.io/owner/travelmap-backend@sha256" "$WORK/rel/m.env"
manifest "$WORK/rel/m.env" "$HEAD_SHA"; sed -i "s|^KEYCLOAK_IMAGE=ghcr.io/owner/|KEYCLOAK_IMAGE=ghcr.io/evil/|" "$WORK/rel/m.env"
dr_bad "an image of another namespace" "is not ghcr.io/owner/travelmap-keycloak@sha256" "$WORK/rel/m.env"
manifest "$WORK/rel/m.env" "$HEAD_SHA" 'EXTRA_HOOK=x'
dr_bad "an unknown key" "unknown key EXTRA_HOOK" "$WORK/rel/m.env"
manifest "$WORK/rel/m.env" "$HEAD_SHA" "RELEASE_COMMIT=$HEAD_SHA"
dr_bad "a key given twice" "RELEASE_COMMIT given twice" "$WORK/rel/m.env"
# shellcheck disable=SC2016  # the literal $(...) is the point: the manifest is data, never run
manifest "$WORK/rel/m.env" "$HEAD_SHA" 'PROXY_IMAGE=$(touch /tmp/pwned)'
dr_bad "a line with shell syntax (it is never sourced)" "unexpected line" "$WORK/rel/m.env"
ln -sf "$WORK/rel/ok.env" "$WORK/rel/link.env"
dr_bad "a symlink" "missing or a symlink" "$WORK/rel/link.env"
manifest "$WORK/rel/m.env" "$(printf '%040d' 9)"
dr_bad "a commit this checkout does not have" "is not in this checkout" "$WORK/rel/m.env"
manifest "$WORK/rel/m.env" "$PARENT_SHA"
dr_bad "an older commit (no silent downgrade)" "use --rollback" "$WORK/rel/m.env"
manifest "$WORK/rel/m.env" "$HEAD_SHA"
RMR="$PARENT_SHA" dr "$DR" --validate "$WORK/rel/m.env"
expect_eq "deploy-release --validate refuses a commit that is not on main" 1 "$rc"
expect_has "  (not on main)" "is not on $PARENT_SHA" "$out"
printf 'FRONTEND_MODE=selfhost\n' >> "$WORK/.env"
dr "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release --validate (selfhost): same frontend settings as this .env passes" 0 "$rc"
printf 'FEATURE_TODAY=false\n' >> "$WORK/.env"
dr "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release --validate (selfhost): a frontend built with other settings is refused" 1 "$rc"
expect_has "  naming the setting" "VITE_FEATURE_TODAY=false" "$out"
base_env; printf 'RELEASE_IMAGE_PREFIX=ghcr.io/owner/travelmap-\n' >> "$WORK/.env"
mkdir -p "$WORK/rel/spool"
dr "$DR" --spool
expect_eq "deploy-release --spool: nothing waiting is not an error" 0 "$rc"
expect_has "  and says so" "No release waiting" "$out"
manifest "$WORK/rel/spool/release-$PARENT_SHA.env" "$PARENT_SHA"
dr "$DR" --spool
expect_eq "deploy-release --spool: a refused manifest fails the unit" 1 "$rc"
expect_eq "  and is kept in state/failed, out of the spool" "1 0" "$(find "$WORK/rel/state/failed" -name 'release-*.env' | wc -l | tr -d ' ') $(find "$WORK/rel/spool" -name 'release-*.env' | wc -l | tr -d ' ')"
dr "$DR" --rollback
expect_eq "deploy-release --rollback without a previous release fails" 1 "$rc"
expect_has "  and says so" "no previous release recorded" "$out"
# OPS-03 provenance: gh attestation verify before anything is pulled, opt-in (RELEASE_VERIFY_ATTESTATION).
mkdir -p "$WORK/attbin"
cat > "$WORK/attbin/gh" <<'EOF'
#!/usr/bin/env bash
# Fake gh: records each call; fails for the image named in GH_FAIL_ON.
printf '%s\n' "$*" >> "$GH_LOG"
case "$*" in *"${GH_FAIL_ON:-@@none@@}"*) echo "verification failed" >&2; exit 1 ;; esac
exit 0
EOF
cat > "$WORK/attbin/docker" <<'EOF'
#!/usr/bin/env bash
printf 'docker %s\n' "$*" >> "$GH_LOG"
exit 0
EOF
chmod +x "$WORK/attbin/gh" "$WORK/attbin/docker"
export GH_LOG="$WORK/gh.log"
att() { : > "$GH_LOG"; PATH="$WORK/attbin:$PATH" dr "$@"; }
att "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release attestation: off by default, gh is never called" "0 0" "$rc $(wc -l < "$GH_LOG" | tr -d ' ')"
att env RELEASE_VERIFY_ATTESTATION=yes "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release attestation: RELEASE_VERIFY_ATTESTATION=yes is refused" 1 "$rc"
expect_has "  and says why" "RELEASE_VERIFY_ATTESTATION must be true or false" "$out"
att env RELEASE_VERIFY_ATTESTATION=true "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release attestation: on without RELEASE_ATTESTATION_REPO is refused" 1 "$rc"
expect_has "  and says what is missing" "needs RELEASE_ATTESTATION_REPO=<owner>/<repo>" "$out"
att env RELEASE_VERIFY_ATTESTATION=true RELEASE_ATTESTATION_REPO=someone-else/tplan "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release attestation: a repo of another owner than the image prefix is refused" 1 "$rc"
expect_has "  and names both owners" "owner 'someone-else' is not the owner of RELEASE_IMAGE_PREFIX 'owner'" "$out"
att env RELEASE_VERIFY_ATTESTATION=true RELEASE_ATTESTATION_REPO=Owner/tplan RELEASE_ATTESTATION_SOURCE=web "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release attestation: an unknown RELEASE_ATTESTATION_SOURCE is refused" 1 "$rc"
att env RELEASE_VERIFY_ATTESTATION=true RELEASE_ATTESTATION_REPO=Owner/tplan "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release attestation: on, every image verified (owner compared in lower case)" 0 "$rc"
expect_eq "  one gh call per image of this mode (backend, tools, Keycloak)" 3 "$(grep -c '^attestation verify oci://ghcr.io/owner/travelmap-' "$GH_LOG")"
expect_has "  by digest, signed by release-images.yml of the repo, GitHub-hosted only, read from GHCR" \
  "attestation verify oci://ghcr.io/owner/travelmap-keycloak@sha256:$(printf '%064d' 3) --repo Owner/tplan --signer-workflow Owner/tplan/.github/workflows/release-images.yml --predicate-type https://slsa.dev/provenance/v1 --deny-self-hosted-runners --bundle-from-oci" "$(cat "$GH_LOG")"
att env RELEASE_VERIFY_ATTESTATION=true RELEASE_ATTESTATION_REPO=Owner/tplan RELEASE_ATTESTATION_SOURCE=api "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release attestation: source api reads GitHub's attestation API (no --bundle-from-oci)" "0 0" "$rc $(grep -c -- '--bundle-from-oci' "$GH_LOG")"
att env RELEASE_VERIFY_ATTESTATION=true RELEASE_ATTESTATION_REPO=Owner/tplan GH_FAIL_ON=travelmap-keycloak "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release attestation: an image without a valid attestation is refused" 1 "$rc"
expect_has "  naming the image" "travelmap-keycloak@sha256:$(printf '%064d' 3): no valid build provenance attestation" "$out"
manifest "$WORK/rel/spool/release-$HEAD_SHA.env" "$HEAD_SHA"
att env RELEASE_VERIFY_ATTESTATION=true RELEASE_ATTESTATION_REPO=Owner/tplan GH_FAIL_ON=travelmap-backend-tools "$DR" --spool
expect_eq "deploy-release attestation (--spool): a failed verification fails the unit" 1 "$rc"
expect_eq "  before anything is pulled, backed up or restarted (docker never called)" 0 "$(grep -c '^docker ' "$GH_LOG")"
expect_eq "  and the manifest goes to state/failed" 1 "$(find "$WORK/rel/state/failed" -name "release-$HEAD_SHA.env" | wc -l | tr -d ' ')"
printf 'FRONTEND_MODE=selfhost\n' >> "$WORK/.env"
att env RELEASE_VERIFY_ATTESTATION=true RELEASE_ATTESTATION_REPO=owner/tplan "$DR" --validate "$WORK/rel/ok.env"
expect_eq "deploy-release attestation (selfhost): the proxy image is verified too" "0 4" "$rc $(grep -c '^attestation verify' "$GH_LOG")"
base_env; printf 'RELEASE_IMAGE_PREFIX=ghcr.io/owner/travelmap-\n' >> "$WORK/.env"
expect_has ".env.example documents RELEASE_VERIFY_ATTESTATION (off)" "# RELEASE_VERIFY_ATTESTATION=false" "$(cat "$HERE/../.env.example")"

# --- OPS-01/OPS-03 pull model: the host reads the release pointer from GHCR, no runner (pull-release.sh) -------
PR="$SCRIPTS/pull-release.sh"
REAL_GIT="$(command -v git)"
mkdir -p "$WORK/pullbin" "$WORK/reg"
cat > "$WORK/pullbin/curl" <<'EOF'
#!/usr/bin/env bash
# Fake GHCR: token, manifest (with its digest header) and config blob from $REG_DIR; logs argv.
printf 'curl %s\n' "$*" >> "$PULL_LOG"
o="" d="" url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) o="$2"; shift 2 ;; -D) d="$2"; shift 2 ;;
    -H|--proto|--max-time|--retry|--max-filesize) shift 2 ;;
    https://*) url="$1"; shift ;; *) shift ;;
  esac
done
case "$url" in
  */token\?*) [ -f "$REG_DIR/no-token" ] && exit 22; printf '{"token":"tok-fake-fake"}\n' ;;
  */manifests/*) cp "$REG_DIR/manifest.json" "$o"; printf 'HTTP/2 200\r\ndocker-content-digest: %s\r\n\r\n' "$(cat "$REG_DIR/digest")" > "$d" ;;
  */blobs/*) cp "$REG_DIR/config.json" "$o" ;;
  *) exit 22 ;;
esac
EOF
cat > "$WORK/pullbin/git" <<EOF
#!/usr/bin/env bash
# Real git, except fetch (no network in tests).
case " \$* " in *" fetch "*) printf 'git %s\n' "\$*" >> "\$PULL_LOG"; exit 0 ;; esac
exec "$REAL_GIT" "\$@"
EOF
cat > "$WORK/pullbin/fake-deploy" <<'EOF'
#!/usr/bin/env bash
printf 'deploy %s\n' "$*" >> "$PULL_LOG"
for a in "$@"; do [ -f "$a" ] && cp "$a" "$PULL_LOG.manifest"; done
exit "${FAKE_DEPLOY_RC:-0}"
EOF
cp "$WORK/attbin/gh" "$WORK/pullbin/gh"
chmod +x "$WORK/pullbin/"*
export PULL_LOG="$WORK/pull.log" REG_DIR="$WORK/reg"
# publish <manifest file> [label override KEY=VALUE]: what release-images.yml pushes, as GHCR serves it.
publish() {
  python3 -I - "$1" "${2:-}" "$REG_DIR" <<'PY'
import hashlib, json, sys
src, override, reg = sys.argv[1], sys.argv[2], sys.argv[3]
labels = {}
for line in open(src):
    k, _, v = line.rstrip("\n").partition("=")
    if k: labels["tplan.release." + k] = v
if override:
    k, _, v = override.partition("=")
    if v == "@@drop": labels.pop("tplan.release." + k, None)
    else: labels["tplan.release." + k] = v
config = json.dumps({"architecture": "amd64", "os": "linux", "config": {"Labels": labels}}).encode()
cd = "sha256:" + hashlib.sha256(config).hexdigest()
manifest = json.dumps({"schemaVersion": 2, "mediaType": "application/vnd.oci.image.manifest.v1+json",
  "config": {"mediaType": "application/vnd.oci.image.config.v1+json", "digest": cd, "size": len(config)},
  "layers": []}).encode()
open(f"{reg}/config.json", "wb").write(config)
open(f"{reg}/manifest.json", "wb").write(manifest)
open(f"{reg}/digest", "w").write("sha256:" + hashlib.sha256(manifest).hexdigest())
PY
}
pull() { : > "$PULL_LOG"; rm -f "$PULL_LOG.manifest"; out="$(env PATH="$WORK/pullbin:$PATH" RELEASE_MAIN_REF="${RMR:-HEAD}" RELEASE_STATE_DIR="$WORK/pull-state" RELEASE_PULL_DEPLOY_CMD="${PDC:-$WORK/pullbin/fake-deploy}" "$@" 2>&1)"; rc=$?; }
base_env; printf 'RELEASE_IMAGE_PREFIX=ghcr.io/owner/travelmap-\n' >> "$WORK/.env"
manifest "$WORK/rel/pull.env" "$HEAD_SHA"
publish "$WORK/rel/pull.env"
pull "$PR"
expect_eq "pull-release: off by default (exit 0, the registry is never read)" "0 0" "$rc $(grep -c '^curl' "$PULL_LOG")"
expect_has "  and says so" "Pull releases are off" "$out"
pull env RELEASE_PULL_ENABLED=yes "$PR"
expect_eq "pull-release: RELEASE_PULL_ENABLED=yes is refused" 1 "$rc"
pull env RELEASE_PULL_ENABLED=true "$PR"
expect_eq "pull-release: on without attestation verification is refused" 1 "$rc"
expect_has "  and says what it needs" "needs RELEASE_VERIFY_ATTESTATION=true" "$out"
PULL_ON=(env RELEASE_PULL_ENABLED=true RELEASE_VERIFY_ATTESTATION=true RELEASE_ATTESTATION_REPO=owner/tplan)
pull "${PULL_ON[@]}" "$PR"
expect_eq "pull-release: a new release pointer is deployed through deploy-release" 0 "$rc"
expect_eq "  the pointer is ghcr.io/owner/travelmap-release:main, read anonymously" 1 "$(grep -c '^curl .*https://ghcr.io/token?scope=repository:owner/travelmap-release:pull' "$PULL_LOG")"
expect_has "  the manifest by tag" "https://ghcr.io/v2/owner/travelmap-release/manifests/main" "$(cat "$PULL_LOG")"
expect_eq "  the pull token never appears on a command line" 0 "$(grep -c 'tok-fake-fake' "$PULL_LOG")"
expect_has "  main is fetched first, so the commit can be checked" "git -C" "$(grep '^git' "$PULL_LOG")"
expect_eq "  the manifest handed over is exactly the release's" "$(cat "$WORK/rel/pull.env")" "$(cat "$PULL_LOG.manifest" 2>/dev/null)"
expect_eq "  the pointer digest is recorded" "$(cat "$REG_DIR/digest")" "$(cat "$WORK/pull-state/pull/last-digest" 2>/dev/null)"
expect_eq "  and the manifest kept in pull/done" 1 "$(find "$WORK/pull-state/pull/done" -name "release-$HEAD_SHA.env" | wc -l | tr -d ' ')"
pull "${PULL_ON[@]}" "$PR"
expect_eq "pull-release: the same pointer again deploys nothing" "0 0" "$rc $(grep -c '^deploy' "$PULL_LOG")"
expect_has "  and says so" "No new release" "$out"
publish "$WORK/rel/pull.env" "PROXY_IMAGE=ghcr.io/owner/travelmap-proxy@sha256:$(printf '%064d' 5)"
FAKE_DEPLOY_RC=1 pull "${PULL_ON[@]}" "$PR"
expect_eq "pull-release: a release that deploy-release refuses fails the unit" 1 "$rc"
expect_eq "  is kept in pull/failed and remembered" "1 $(cat "$REG_DIR/digest")" "$(find "$WORK/pull-state/pull/failed" -name 'release-*.env' | wc -l | tr -d ' ') $(cat "$WORK/pull-state/pull/failed-digest" 2>/dev/null)"
expect_eq "  the last good release stays recorded" 0 "$(grep -c "$(cat "$REG_DIR/digest")" "$WORK/pull-state/pull/last-digest")"
pull "${PULL_ON[@]}" "$PR"
expect_eq "pull-release: a release that failed is not retried every tick" "0 0" "$rc $(grep -c '^deploy' "$PULL_LOG")"
expect_has "  and says how to retry" "rm $WORK/pull-state/pull/failed-digest" "$out"
pull_bad() { # <label> <expected message>
  pull "${PULL_ON[@]}" "$PR"
  expect_eq "pull-release refuses $1" "1 0" "$rc $(grep -c '^deploy' "$PULL_LOG")"
  expect_has "  ($1)" "$2" "$out"
}
publish "$WORK/rel/pull.env" "RELEASE_COMMIT=$HEAD_SHA"; printf 'sha256:%064d' 1 > "$REG_DIR/digest"
pull_bad "a manifest that does not match its digest" "does not match its digest"
publish "$WORK/rel/pull.env"; printf '{"config":{"Labels":{}}}' > "$REG_DIR/config.json"
pull_bad "a config blob that does not match its digest" "config blob does not match"
publish "$WORK/rel/pull.env" "KEYCLOAK_IMAGE=@@drop"
pull_bad "a pointer without one of the release labels" "labels are incomplete or malformed"
# shellcheck disable=SC2016  # the literal $(...) is the point: labels are data
publish "$WORK/rel/pull.env" 'PROXY_IMAGE=$(touch /tmp/pwned)'
pull_bad "a label with shell syntax" "labels are incomplete or malformed"
publish "$WORK/rel/pull.env"; python3 -I -c 'import hashlib,json,sys; m=json.dumps({"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[]}).encode(); open(sys.argv[1]+"/manifest.json","wb").write(m); open(sys.argv[1]+"/digest","w").write("sha256:"+hashlib.sha256(m).hexdigest())' "$REG_DIR"
pull_bad "an image index instead of the pointer image" "is not a release pointer image"
touch "$REG_DIR/no-token"
pull_bad "a package it cannot read anonymously" "is the package public?"
rm -f "$REG_DIR/no-token"
rm -rf "$WORK/pull-state"
publish "$WORK/rel/pull.env"
: > "$GH_LOG"
PDC="$DR" pull "${PULL_ON[@]}" "$PR" --check
expect_eq "pull-release --check: the real deploy-release --validate accepts the release, attestations included" "0 3" "$rc $(grep -c '^attestation verify' "$GH_LOG")"
expect_eq "  and records nothing" 0 "$(find "$WORK/pull-state/pull" -maxdepth 1 -name '*-digest' | wc -l | tr -d ' ')"
publish "$WORK/rel/pull.env" "BACKEND_IMAGE=ghcr.io/evil/travelmap-backend@sha256:$(printf '%064d' 1)"
PDC="$DR" pull "${PULL_ON[@]}" "$PR" --check
expect_eq "pull-release --check: deploy-release still refuses an image of another namespace" 1 "$rc"
expect_has "  (its own message)" "is not ghcr.io/owner/travelmap-backend@sha256" "$out"
for f in travelmap-pull-release.service travelmap-pull-release.timer; do
  expect_has "$f.example is marked as an example that no script installs" "EXAMPLE ONLY" "$(cat "$HERE/../systemd/examples/$f.example")"
done
expect_has "the pull service runs pull-release.sh as the deploy user" "ExecStart=@SELFHOST_DIR@/scripts/pull-release.sh" "$(cat "$HERE/../systemd/examples/travelmap-pull-release.service.example")"
expect_has "the pull timer ticks every 5 minutes" "OnUnitInactiveSec=5min" "$(cat "$HERE/../systemd/examples/travelmap-pull-release.timer.example")"
expect_eq "no script enables the pull timer" 0 "$(grep -l 'enable.*travelmap-pull-release' "$SCRIPTS"/*.sh 2>/dev/null | wc -l | tr -d ' ')"
expect_has ".env.example documents RELEASE_PULL_ENABLED (off)" "# RELEASE_PULL_ENABLED=false" "$(cat "$HERE/../.env.example")"
base_env; printf 'RELEASE_IMAGE_PREFIX=ghcr.io/owner/travelmap-\n' >> "$WORK/.env"

for f in travelmap-release.path travelmap-release.service; do
  expect_has "$f.example is marked as an example that no script installs" "EXAMPLE ONLY" "$(cat "$HERE/../systemd/examples/$f.example")"
done
expect_has "the release service runs as the deploy user, from the spool" "ExecStart=@SELFHOST_DIR@/scripts/deploy-release.sh --spool" "$(cat "$HERE/../systemd/examples/travelmap-release.service.example")"

printf '\n%d passed, %d failed\n' "$pass" "$failn"
[ "$failn" -eq 0 ]
