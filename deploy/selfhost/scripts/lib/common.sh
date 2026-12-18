#!/usr/bin/env bash
# Shared helpers for deploy/selfhost/scripts/*.sh. Source it; do not run it.
#
# Every script works from any current directory: SELFHOST_DIR is the
# deploy/selfhost folder, REPO_DIR the repository root.
# shellcheck disable=SC2034  # variables here are used by the sourcing scripts

SELFHOST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
REPO_DIR="$(cd "$SELFHOST_DIR/../.." && pwd)"
ENV_FILE="${SELFHOST_ENV_FILE:-$SELFHOST_DIR/.env}"
COMPOSE_FILE_PATH="$SELFHOST_DIR/docker-compose.prod.yml"
DRY_RUN="${DRY_RUN:-0}"
# BuildKit's default provenance attestation embeds a timestamp, so every
# rebuild produced a new image ID and `up` recreated containers for nothing.
export BUILDX_NO_DEFAULT_ATTESTATIONS=1

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_OK=$'\e[32m'; C_WARN=$'\e[33m'; C_ERR=$'\e[31m'; C_DIM=$'\e[2m'; C_OFF=$'\e[0m'
else
  C_OK=''; C_WARN=''; C_ERR=''; C_DIM=''; C_OFF=''
fi

say()  { printf '%s\n' "$*"; }
step() { printf '\n%s==> %s%s\n' "$C_OK" "$*" "$C_OFF"; }
ok()   { printf '%s[ OK ]%s %s\n' "$C_OK" "$C_OFF" "$*"; }
warn() { printf '%s[WARN]%s %s\n' "$C_WARN" "$C_OFF" "$*" >&2; }
fail() { printf '%s[FAIL]%s %s\n' "$C_ERR" "$C_OFF" "$*" >&2; }
die()  { fail "$*"; exit 1; }
lc()  { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }  # lower case without a bash 4+ expansion (macOS has 3.2)

# Run a command, or only print it with --dry-run.
run() {
  if [ "$DRY_RUN" = 1 ]; then
    printf '%s[dry-run]%s %s\n' "$C_DIM" "$C_OFF" "$*"
    return 0
  fi
  "$@"
}

# Parse a KEY=value file without executing it (values may contain spaces,
# '<', '>' or '$', e.g. EMAIL_FROM=TravelMap <login@example.com>).
# Variables already set in the environment win, like docker compose does.
load_env_file() {
  local file="$1" line key value
  [ -f "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in ''|'#'*|[[:space:]]*'#'*) continue ;; esac
    [[ "$line" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    if [[ "$value" =~ ^\"(.*)\"$ ]] || [[ "$value" =~ ^\'(.*)\'$ ]]; then
      value="${BASH_REMATCH[1]}"
    fi
    if [ -z "${!key+x}" ]; then
      export "$key=$value"
    fi
  done < "$file"
}

# Load .env and compute the derived settings both modes need. Exports them so
# docker compose interpolates them (shell env beats .env in compose).
# env_put FILE KEY VALUE [--if-absent]: set KEY=VALUE in the .env file (mode 600 kept), replacing an earlier KEY line;
# with --if-absent, leave the file alone when it already has a KEY line (commented-out lines do not count). The value
# never reaches the terminal or a command line of another program. Prints "same", "kept" or "written".
env_put() {
  local file="$1" key="$2" value="$3" tmp
  if [ "${4:-}" = --if-absent ] && grep -q "^${key}=" "$file"; then printf kept; return 0; fi
  if [ "$(sed -n "s/^${key}=//p" "$file" | tail -n 1)" = "$value" ] && grep -q "^${key}=" "$file"; then printf same; return 0; fi
  tmp="$(mktemp "$file.XXXXXX")"
  chmod 600 "$tmp"
  grep -v "^${key}=" "$file" > "$tmp" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  mv "$tmp" "$file"
  printf written
}

load_config() {
  if [ ! -f "$ENV_FILE" ]; then
    die "$ENV_FILE not found. Run: cp $SELFHOST_DIR/.env.example $ENV_FILE && chmod 600 $ENV_FILE && $SELFHOST_DIR/scripts/gen-secrets.sh"
  fi
  check_env_permissions
  load_env_file "$ENV_FILE"
  derive_config
  resolve_mail_sender
  render_kc_admin_gate
}

check_env_permissions() {
  local mode
  mode=$(stat -c '%a' "$ENV_FILE" 2>/dev/null || echo "")
  case "$mode" in
    600|400|'') ;;
    *) warn "$ENV_FILE is readable by other users (mode $mode). Fix: chmod 600 $ENV_FILE" ;;
  esac
}

# Print one string value of config/deploy-defaults.json (python3 is a bootstrap
# requirement). Fails with a clear message when the file is missing, is not valid
# JSON or lacks the key, so a broken checkout never silently falls back to a guess.
deploy_default() {
  local key="$1" file="${DEPLOY_DEFAULTS_FILE:-$REPO_DIR/config/deploy-defaults.json}" value
  [ -f "$file" ] || die "$file not found: set $([ "$key" = pagesOrigin ] && echo FRONTEND_ORIGIN || echo FRONTEND_BASE_PATH) in .env, or restore the file (git checkout config/deploy-defaults.json)."
  value="$(python3 -I -c '
import json, sys
try:
    with open(sys.argv[1], encoding="utf-8") as f:
        v = json.load(f)[sys.argv[2]]
except (OSError, ValueError, KeyError, TypeError):
    sys.exit(1)
if not isinstance(v, str) or not v:
    sys.exit(1)
print(v)' "$file" "$key")" \
    || die "$file is not valid JSON with a non-empty string \"$key\"."
  printf '%s' "$value"
}

# MAIL-01: ONE sender for every e-mail (Keycloak's and the backend's). Set it in
# .env as MAIL_FROM (address, or "Name <address>") and optionally MAIL_FROM_NAME.
# EMAIL_FROM and SMTP_FROM are backward-compatible aliases of MAIL_FROM. Every one
# that is set must agree (same address, case-insensitive; same display name where
# two give one) or this dies with a message naming the settings: there is no
# silent precedence, so the two mail paths cannot drift. Same rules as
# resolveMailSender in backend/src/auth/otp-email.ts.
# Exports MAIL_FROM_ADDRESS, MAIL_FROM_DISPLAY_NAME (default TPlan) and the
# canonical MAIL_FROM / MAIL_FROM_NAME / EMAIL_FROM / SMTP_FROM, which docker
# compose passes to the backend (shell env beats .env) and keycloak-apply.sh
# passes to Terraform. Does nothing when no sender is set (callers check).
resolve_mail_sender() {
  local setting raw addr name="" name_from="" addr_from="" a n found=0
  for setting in MAIL_FROM EMAIL_FROM SMTP_FROM; do
    raw="${!setting:-}"
    raw="${raw#"${raw%%[![:space:]]*}"}"; raw="${raw%"${raw##*[![:space:]]}"}"
    [ -n "$raw" ] || continue
    if [[ "$raw" =~ ^(.*)\<([^\<\>]+)\>$ ]]; then
      n="${BASH_REMATCH[1]}"; a="${BASH_REMATCH[2]}"
      n="${n#"${n%%[![:space:]]*}"}"; n="${n%"${n##*[![:space:]]}"}"
      n="${n#\"}"; n="${n%\"}"
    else
      n=""; a="$raw"
    fi
    [[ "$a" =~ ^[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}$ ]] \
      || die "$setting is not a valid address (use you@example.com or \"Name <you@example.com>\")."
    if [ "$found" = 1 ] && [ "$(lc "$a")" != "$(lc "$addr")" ]; then
      die "$addr_from and $setting name different sender addresses. Set MAIL_FROM only (EMAIL_FROM and SMTP_FROM are old aliases), or make them equal."
    fi
    if [ "$found" = 0 ]; then addr="$a"; addr_from="$setting"; found=1; fi
    if [ -n "$n" ]; then
      [ -z "$name" ] || [ "$name" = "$n" ] || die "$name_from and $setting disagree on the sender display name. Set MAIL_FROM_NAME only, or make them equal."
      name="$n"; name_from="$setting"
    fi
  done
  n="${MAIL_FROM_NAME:-}"
  n="${n#"${n%%[![:space:]]*}"}"; n="${n%"${n##*[![:space:]]}"}"
  if [ -n "$n" ]; then
    case "$n" in *[\"\\\<\>]*|*[[:cntrl:]]*) die "MAIL_FROM_NAME must not contain quotes, backslashes, angle brackets or control characters." ;; esac
    [ -z "$name" ] || [ "$name" = "$n" ] || die "$name_from and MAIL_FROM_NAME disagree on the sender display name. Set MAIL_FROM_NAME only, or make them equal."
    name="$n"
  fi
  if [ "$found" = 0 ]; then
    [ -z "$name" ] || die "MAIL_FROM_NAME is set but MAIL_FROM (the address) is not."
    return 0
  fi
  name="${name:-TPlan}"
  export MAIL_FROM_ADDRESS="$addr" MAIL_FROM_DISPLAY_NAME="$name"
  export MAIL_FROM="$addr" MAIL_FROM_NAME="$name"
  export EMAIL_FROM="$name <$addr>" SMTP_FROM="$name <$addr>"
}

is_fqdn() {
  [[ "$1" =~ ^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$ ]]
}

# HOST-FE-01: an extra frontend URL for the Keycloak realm. Exactly what terraform/keycloak
# (variable extra_app_urls) accepts: lower-case https, an exact dotted host with an optional
# port, optionally followed by /segment/ path parts ending in "/". No wildcard, query, fragment,
# credentials or dot segments.
is_frontend_url() {
  local u="$1"
  [[ "$u" =~ ^https://([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?(:[0-9]{1,5})?(/([A-Za-z0-9._-]+/)*)?$ ]] || return 1
  case "$u" in */./*|*/../*) return 1 ;; esac
}

# FRONTEND_MODE=pages (default: GitHub Pages serves the site, nothing below changes anything) or
# selfhost (the kit serves the built frontend at https://PUBLIC_HOST/, same origin as /api and /auth;
# docs/design/FRONTEND-SAME-ORIGIN.md). Pure: reads and exports variables only (unit tested).
# Needs FRONTEND_ORIGIN, FRONTEND_BASE_PATH (no trailing slash) and, for selfhost, PUBLIC_HOST.
#
# In selfhost mode the primary frontend becomes https://PUBLIC_HOST with base path "" (= "/"). The
# FRONTEND_ORIGIN / FRONTEND_BASE_PATH of .env then name the OLD Pages site: it stays registered in
# Keycloak (and allowed by CORS) until FRONTEND_PAGES_ALSO=false, so the move has no flag day and
# FRONTEND_MODE=pages is a working rollback. FRONTEND_ORIGIN_EXTRA lists further frontends
# (space or comma separated https URLs, validated, no wildcards), e.g. to register the server
# BEFORE the switch while still in pages mode.
#
# Exports: FRONTEND_MODE, FRONTEND_ORIGIN, FRONTEND_BASE_PATH, FRONTEND_EXTRA_URLS (space separated,
# each "https://host/" or "https://host/path/"), FRONTEND_PAGES_URL (the old Pages site while it is
# kept registered, else empty), FRONTEND_ALLOWED_ORIGINS (CORS default: primary + extras) and, for
# selfhost, APP_BASE_PATH=/ (backend e-mail links).
derive_frontend() {
  # A script that calls another one (update.sh runs keycloak-apply.sh) hands the child the DERIVED
  # FRONTEND_ORIGIN / FRONTEND_BASE_PATH through the environment, and the child then took the server
  # for the old site: no extra URL, so its Keycloak plan wanted to drop the Pages site. Derive from
  # what was configured, remembered on the first pass.
  if [ -n "${FRONTEND_CONFIGURED_ORIGIN+x}" ]; then
    FRONTEND_ORIGIN="$FRONTEND_CONFIGURED_ORIGIN"
    FRONTEND_BASE_PATH="$FRONTEND_CONFIGURED_BASE_PATH"
  else
    export FRONTEND_CONFIGURED_ORIGIN="$FRONTEND_ORIGIN" FRONTEND_CONFIGURED_BASE_PATH="$FRONTEND_BASE_PATH"
  fi
  FRONTEND_MODE="${FRONTEND_MODE:-pages}"
  case "$FRONTEND_MODE" in
    pages|selfhost) ;;
    *) die "FRONTEND_MODE must be pages or selfhost (got '$FRONTEND_MODE')." ;;
  esac
  local also="${FRONTEND_PAGES_ALSO:-true}"
  case "$also" in
    true|false) ;;
    *) die "FRONTEND_PAGES_ALSO must be true or false (got '$also')." ;;
  esac
  local extras=() url norm known e origins
  FRONTEND_PAGES_URL=""
  if [ "$FRONTEND_MODE" = selfhost ]; then
    [ "${HOST_MODE:-single-host}" = single-host ] \
      || die "FRONTEND_MODE=selfhost needs HOST_MODE=single-host: the frontend, /api and /auth must share ONE origin (with subdomains they cannot)."
    [ -n "${PUBLIC_HOST:-}" ] || die "FRONTEND_MODE=selfhost needs PUBLIC_HOST in .env."
    local old_site="${FRONTEND_ORIGIN}${FRONTEND_BASE_PATH%/}/"
    local old_origin="$FRONTEND_ORIGIN"
    FRONTEND_ORIGIN="https://$PUBLIC_HOST"
    FRONTEND_BASE_PATH=""
    export APP_BASE_PATH=/
    if [ "$also" = true ] && [ "$old_origin" != "$FRONTEND_ORIGIN" ]; then
      extras+=("$old_site")
      FRONTEND_PAGES_URL="$old_site"
    fi
  fi
  local list="${FRONTEND_ORIGIN_EXTRA:-}"
  list="${list//,/ }"
  set -f   # the list below is split into words; a '*' in it must stay a literal (and is then refused)
  for url in $list; do
    if ! is_frontend_url "$url"; then
      set +f
      die "FRONTEND_ORIGIN_EXTRA entry '$url' is not allowed: use an exact lower-case https origin, optionally with a /path/ ending in / (no wildcard, query or credentials), e.g. https://box.tailnet.ts.net or https://site.example.org/app/."
    fi
    extras+=("$url")
  done
  set +f
  norm=""
  origins="$FRONTEND_ORIGIN"
  for url in ${extras[@]+"${extras[@]}"}; do
    [[ "$url" =~ ^https://[^/]+$ ]] && url="$url/"
    known=0
    for e in $norm "${FRONTEND_ORIGIN}${FRONTEND_BASE_PATH%/}/"; do [ "$e" = "$url" ] && known=1; done
    [ "$known" = 0 ] || continue
    norm="${norm:+$norm }$url"
    [[ "$url" =~ ^(https://[^/]+) ]]
    e="${BASH_REMATCH[1]}"
    case ",$origins," in *",$e,"*) ;; *) origins="$origins,$e" ;; esac
  done
  FRONTEND_EXTRA_URLS="$norm"
  FRONTEND_ALLOWED_ORIGINS="$origins"
  export FRONTEND_MODE FRONTEND_ORIGIN FRONTEND_BASE_PATH FRONTEND_EXTRA_URLS FRONTEND_PAGES_URL FRONTEND_ALLOWED_ORIGINS
}

# Validate HOST_MODE/INGRESS and export the derived URLs, proxy binding and
# compose profiles. Pure: reads and exports variables only (unit tested).
derive_config() {
  HOST_MODE="${HOST_MODE:-single-host}"
  export KC_RELATIVE_PATH=/auth
  export KEYCLOAK_REALM="${KEYCLOAK_REALM:-japan-trip}"
  export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-travelmap}"
  export PROXY_PORT="${PROXY_PORT:-28080}"
  export KC_ADMIN_PORT="${KC_ADMIN_PORT:-28081}"
  # A3: the tailnet-only admin listener of the proxy (Caddy :8081) is published on
  # 127.0.0.1:KC_ADMIN_PROXY_PORT, and `tailscale serve --https=KC_ADMIN_TAILNET_PORT`
  # points at it. The tailnet port must not be one Funnel can open (443, 8443, 10000).
  export KC_ADMIN_PROXY_PORT="${KC_ADMIN_PROXY_PORT:-28082}"
  export KC_ADMIN_TAILNET_PORT="${KC_ADMIN_TAILNET_PORT:-9443}"
  [[ "$KC_ADMIN_TAILNET_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$KC_ADMIN_TAILNET_PORT" -le 65535 ] \
    || die "KC_ADMIN_TAILNET_PORT '$KC_ADMIN_TAILNET_PORT' is not a TCP port."
  case "$KC_ADMIN_TAILNET_PORT" in
    443|8443|10000) die "KC_ADMIN_TAILNET_PORT=$KC_ADMIN_TAILNET_PORT is a port Tailscale Funnel can open; the admin console must stay tailnet-only (use 9443)." ;;
  esac
  [[ "$KC_ADMIN_PROXY_PORT" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$KC_ADMIN_PROXY_PORT" -le 65535 ] \
    || die "KC_ADMIN_PROXY_PORT '$KC_ADMIN_PROXY_PORT' is not a TCP port."
  # Origin and app path come from config/deploy-defaults.json (shared with Terraform,
  # the backend CORS default and the frontend); .env values still win. The file is
  # only read when a value is missing.
  FRONTEND_ORIGIN="${FRONTEND_ORIGIN:-$(deploy_default pagesOrigin)}" || exit 1
  FRONTEND_BASE_PATH="${FRONTEND_BASE_PATH:-$(deploy_default appBasePath)}" || exit 1
  # .env style has no trailing slash (the JSON has one: Terraform appends it anyway).
  FRONTEND_BASE_PATH="${FRONTEND_BASE_PATH%/}"
  export FRONTEND_ORIGIN FRONTEND_BASE_PATH
  export BACKUP_DIR="${BACKUP_DIR:-$SELFHOST_DIR/backups}"
  export BACKUP_KEEP="${BACKUP_KEEP:-14}"
  local default_hops
  case "$HOST_MODE" in
    single-host)
      PUBLIC_HOST="${PUBLIC_HOST%.}"
      [ -n "$PUBLIC_HOST" ] || die "HOST_MODE=single-host needs PUBLIC_HOST in .env (e.g. legion.tail1234.ts.net)."
      is_fqdn "$PUBLIC_HOST" || die "PUBLIC_HOST '$PUBLIC_HOST' is not a host name (no https://, no path, no port)."
      INGRESS="${INGRESS:-funnel}"
      [ "$INGRESS" = funnel ] || die "HOST_MODE=single-host supports INGRESS=funnel only (got '$INGRESS')."
      export API_HOST="$PUBLIC_HOST" AUTH_HOST="$PUBLIC_HOST"
      export CADDY_CONFIG=single-host COMPOSE_PROFILES=local-proxy
      default_hops=2 ;;
    subdomains)
      [ -n "${DOMAIN:-}" ] || die "HOST_MODE=subdomains needs DOMAIN in .env (e.g. example.com)."
      is_fqdn "$DOMAIN" || die "DOMAIN '$DOMAIN' is not a domain name (no https://, no path)."
      INGRESS="${INGRESS:-cloudflared}"
      export API_HOST="api.$DOMAIN" AUTH_HOST="auth.$DOMAIN"
      case "$INGRESS" in
        cloudflared)
          [ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ] || die "INGRESS=cloudflared needs CLOUDFLARE_TUNNEL_TOKEN in .env."
          export CADDY_CONFIG=subdomains-tunnel COMPOSE_PROFILES=local-proxy,cloudflared
          default_hops=2 ;;
        caddy)
          [ -n "${ACME_EMAIL:-}" ] || die "INGRESS=caddy needs ACME_EMAIL in .env (Let's Encrypt contact)."
          export CADDY_CONFIG=subdomains-https COMPOSE_PROFILES=public-proxy
          default_hops=1 ;;
        *) die "INGRESS must be cloudflared or caddy with HOST_MODE=subdomains (got '$INGRESS')." ;;
      esac ;;
    *) die "HOST_MODE must be single-host or subdomains (got '$HOST_MODE')." ;;
  esac
  export HOST_MODE INGRESS PUBLIC_HOST="${PUBLIC_HOST:-}" DOMAIN="${DOMAIN:-}"
  derive_frontend
  export TRUSTED_PROXY_HOPS="${TRUSTED_PROXY_HOPS:-$default_hops}"
  export KC_PUBLIC_URL="https://${AUTH_HOST}${KC_RELATIVE_PATH}"
  export API_PUBLIC_URL="https://${API_HOST}/api"
  # Passkeys (WebAuthn) are bound to the host the Keycloak login page runs on.
  export PASSKEY_RP_ID="${PASSKEY_RP_ID:-$AUTH_HOST}"
  # CORS: the primary frontend plus every registered extra (just FRONTEND_ORIGIN when there are none).
  export ALLOWED_ORIGINS="${ALLOWED_ORIGINS:-$FRONTEND_ALLOWED_ORIGINS}"
  derive_kc_admin_access
}

# One Tailscale login (you@example.com, you@github): conservative on purpose, it is
# written into a Caddyfile and sent as an HTTP header value.
valid_ts_login() { [[ "$1" =~ ^[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9.-]{1,128}$ ]]; }

# OWNER-ADMIN-02: tailnet access to the Keycloak admin console, ON by default and fail-safe.
# KC_ADMIN_VIA_TAILSCALE unset or empty = true; false switches it off. Sets KC_ADMIN_GATE_STATE:
#   on           true + valid KC_ADMIN_TAILSCALE_LOGIN: the generated Caddy gate serves the console to those logins
#   off          KC_ADMIN_VIA_TAILSCALE=false
#   no-login     true but no login: console closed for everyone (the historic 404s), no matcher generated
#   unsupported  true but this host mode is not single-host/funnel (no Tailscale serve headers): off
#   bad-value / bad-login  a typo: callers decide (derive_config dies, smoke.sh reports a FAIL)
# Arguments: HOST_MODE and INGRESS ("" = unknown, assumed supported: smoke.sh --public-only on a laptop).
# The logins end up inside a Caddyfile, so only a conservative character set is accepted (no
# whitespace, quotes, braces, '#', '*', backslash or '$'). KC_ADMIN_GATE_MSG explains bad-*.
# Does not modify KC_ADMIN_VIA_TAILSCALE / KC_ADMIN_TAILSCALE_LOGIN (child scripts recompute).
resolve_kc_admin_gate() {
  local host_mode="${1:-}" ingress="${2:-}" via="${KC_ADMIN_VIA_TAILSCALE:-}" logins="${KC_ADMIN_TAILSCALE_LOGIN:-}" item
  [ -n "$via" ] || via=true
  KC_ADMIN_GATE_MSG=""
  case "$via" in
    false) KC_ADMIN_GATE_STATE=off; return 0 ;;
    true) ;;
    *) KC_ADMIN_GATE_STATE=bad-value; KC_ADMIN_GATE_MSG="KC_ADMIN_VIA_TAILSCALE must be true or false (got '$via')."; return 0 ;;
  esac
  if { [ -n "$host_mode" ] && [ "$host_mode" != single-host ]; } || { [ -n "$ingress" ] && [ "$ingress" != funnel ]; }; then
    KC_ADMIN_GATE_STATE=unsupported; return 0
  fi
  if [ -z "$logins" ]; then KC_ADMIN_GATE_STATE=no-login; return 0; fi
  if [[ "$logins" == *,,* || "$logins" == ,* || "$logins" == *, ]]; then
    KC_ADMIN_GATE_STATE=bad-login; KC_ADMIN_GATE_MSG="KC_ADMIN_TAILSCALE_LOGIN has an empty entry (stray comma)."; return 0
  fi
  while IFS= read -r item; do
    if ! valid_ts_login "$item"; then
      KC_ADMIN_GATE_STATE=bad-login
      KC_ADMIN_GATE_MSG="KC_ADMIN_TAILSCALE_LOGIN entry '$item' is not a Tailscale login (letters, digits . _ + - then @ then a domain; entries separated by single commas, no spaces, quotes or other characters)."
      return 0
    fi
  done < <(printf '%s\n' "${logins//,/$'\n'}")
  KC_ADMIN_GATE_STATE=on
}

# The [WARN] lines deploy.sh, status.sh and smoke.sh print for the states that need attention.
# Needs KC_ADMIN_GATE_STATE (resolve_kc_admin_gate / load_config). Prints nothing for on and off.
kc_admin_gate_warnings() {
  case "${KC_ADMIN_GATE_STATE:-}" in
    no-login)
      warn "Admin console from the tailnet is ON by default but KC_ADMIN_TAILSCALE_LOGIN is empty: the console stays CLOSED for everyone (404, as before). Set your Tailscale login in .env and run ./scripts/deploy.sh --no-build to use it, or set KC_ADMIN_VIA_TAILSCALE=false to silence this." ;;
    unsupported)
      warn "Admin console from the tailnet is ON by default but needs HOST_MODE=single-host with INGRESS=funnel (Tailscale serve identity headers): it is OFF here and the console stays closed (404). KC_ADMIN_VIA_TAILSCALE=false silences this." ;;
  esac
}

derive_kc_admin_access() {
  resolve_kc_admin_gate "$HOST_MODE" "$INGRESS"
  case "$KC_ADMIN_GATE_STATE" in
    bad-value|bad-login) die "$KC_ADMIN_GATE_MSG" ;;
    off) [ -z "${KC_ADMIN_TAILSCALE_LOGIN:-}" ] || warn "KC_ADMIN_TAILSCALE_LOGIN is set but KC_ADMIN_VIA_TAILSCALE=false: the admin console stays closed." ;;
  esac
  export KC_ADMIN_GATE_STATE
  # While the gate is on, hostname-admin is the tailnet-only listener (A3): the public name on the
  # `tailscale serve` port, one origin for page, master-realm login and 3p-cookies iframe. It is never
  # the public URL, which answers 404 for the console. Every other state keeps the loopback URL.
  if [ "$KC_ADMIN_GATE_STATE" = on ]; then
    export KC_HOSTNAME_ADMIN_URL="https://${PUBLIC_HOST}:${KC_ADMIN_TAILNET_PORT}${KC_RELATIVE_PATH}"
  else
    export KC_HOSTNAME_ADMIN_URL="http://localhost:${KC_ADMIN_PORT}/auth"
  fi
}

# Where the Caddy fragment generated from the settings above lives (mounted into the
# proxy container by docker-compose.prod.yml; git-ignored). Tests override the dir.
kc_admin_gate_file() { printf '%s' "${KC_ADMIN_GATE_DIR:-$SELFHOST_DIR/caddy/generated}/kc-admin.caddy"; }

# The fragment snippets.caddy imports inside kc_admin_tailnet, the tailnet-only listener
# (never the public site, which always answers 404 for these paths, A3), BEFORE its 404.
# OFF: a comment only (all 404). ON: the admin paths plus the static resources the console
# loads, answered by Keycloak only when the request carries Tailscale-User-Login equal to
# one of the owner logins (Caddy's header matcher: exact, case-sensitive; '*' cannot occur,
# it is refused).
kc_admin_gate_content() {
  if [ "${KC_ADMIN_GATE_STATE:-off}" != on ]; then
    printf '# admin gate %s: /auth/admin* and /auth/realms/master* stay 404 for everyone (generated by scripts/lib/common.sh)' "${KC_ADMIN_GATE_STATE:-off}"
    return
  fi
  # One matcher + handle per login (Caddy's header matcher takes one value per line).
  local login n=0
  printf '%s\n' '# KC_ADMIN_VIA_TAILSCALE=true (generated by scripts/lib/common.sh; do not edit)'
  while IFS= read -r login; do
    n=$((n + 1))
    printf '@kc_admin_tailnet_%s {\n\tpath /auth/admin /auth/admin/* /auth/realms/master /auth/realms/master/* /auth/resources/*\n\theader Tailscale-User-Login %s\n}\n' "$n" "$login"
    # shellcheck disable=SC2016  # {$PUBLIC_HOST} is Caddy placeholder text, not shell
    printf 'handle @kc_admin_tailnet_%s {\n\timport keycloak_admin_proxy {$PUBLIC_HOST} {$KC_ADMIN_TAILNET_PORT:9443}\n}\n' "$n"
  done < <(printf '%s\n' "${KC_ADMIN_TAILSCALE_LOGIN//,/$'\n'}")
}

# Write the fragment (only when it changed) and export KC_ADMIN_GATE_HASH: it goes into
# the proxy container's environment, so a changed gate RECREATES the container (Caddy
# reads its snippets only at start; a bind-mount change alone would not be noticed).
render_kc_admin_gate() {
  local file content
  file="$(kc_admin_gate_file)"
  content="$(kc_admin_gate_content)"
  mkdir -p "$(dirname "$file")" 2>/dev/null || die "cannot create $(dirname "$file")"
  if [ ! -f "$file" ] || [ "$(cat "$file")" != "$content" ]; then
    printf '%s\n' "$content" > "$file" || die "cannot write $file"
  fi
  KC_ADMIN_GATE_HASH="$(printf '%s' "$content" | sha256sum | cut -c1-16)"
  export KC_ADMIN_GATE_HASH
}

# Fail when required secrets are missing or still placeholders.
require_secrets() {
  local name missing=()
  for name in POSTGRES_SUPERUSER_PASSWORD APP_DB_PASSWORD KC_DB_PASSWORD KC_ADMIN_PASSWORD OTP_SECRET; do
    case "${!name:-}" in ''|CHANGE_ME*) missing+=("$name") ;; esac
  done
  [ "${#missing[@]}" -eq 0 ] || die "Secrets not set in .env: ${missing[*]}. Run ./scripts/gen-secrets.sh"
}

# docker compose with the right file, project and profiles.
compose() {
  local files=(-f "$COMPOSE_FILE_PATH")
  # FRONTEND_MODE=selfhost: the proxy image carries the built frontend (docker-compose.frontend.yml).
  if [ "${FRONTEND_MODE:-pages}" = selfhost ]; then
    files+=(-f "$SELFHOST_DIR/docker-compose.frontend.yml")
  fi
  # Test harnesses add files here (deploy/selfhost/tests); not for production.
  if [ -n "${SELFHOST_COMPOSE_OVERRIDE:-}" ]; then
    files+=(-f "$SELFHOST_COMPOSE_OVERRIDE")
  fi
  docker compose --project-directory "$SELFHOST_DIR" --env-file "$ENV_FILE" "${files[@]}" "$@"
}

# Base URL of the local reverse proxy (what Funnel/cloudflared point at).
local_proxy_url() {
  if [ "${INGRESS:-}" = caddy ]; then
    printf 'http://127.0.0.1:80'
  else
    printf 'http://127.0.0.1:%s' "$PROXY_PORT"
  fi
}

# Base URL of the tailnet-only admin listener (what `tailscale serve --https=9443` points at).
admin_proxy_url() { printf 'http://127.0.0.1:%s' "${KC_ADMIN_PROXY_PORT:-28082}"; }

# GET a path through the local proxy, pretending to be the public host, and
# print the HTTP status (000 when nothing answers).
proxy_status() {
  local host="$1" path="$2"
  curl -s -o /dev/null -w '%{http_code}' --max-time 10 \
    -H "Host: $host" -H 'X-Forwarded-Proto: https' "$(local_proxy_url)$path" 2>/dev/null || true
}

# The commit in /version.json served by the local proxy (FRONTEND_MODE=selfhost), or empty. Only hex or "unknown"
# is printed, whatever the file holds.
proxy_version_commit() {
  local host="$1" body
  body="$(curl -s --max-time 10 -H "Host: $host" -H 'X-Forwarded-Proto: https' "$(local_proxy_url)/version.json" 2>/dev/null || true)"
  printf '%s' "$body" | sed -n 's/^{"commit":"\([0-9a-f]\{7,40\}\|unknown\)"}$/\1/p' | head -n 1
}

# Wait until GET <path> through the proxy answers 200, up to <seconds>.
wait_for_ready() {
  local host="$1" path="$2" seconds="${3:-120}" waited=0 code
  while [ "$waited" -lt "$seconds" ]; do
    code=$(proxy_status "$host" "$path")
    [ "$code" = 200 ] && return 0
    sleep 3
    waited=$((waited + 3))
  done
  return 1
}
