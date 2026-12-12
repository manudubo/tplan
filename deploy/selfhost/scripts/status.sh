#!/usr/bin/env bash
# One-screen health report. Read-only: changes nothing.
#
#   ./scripts/status.sh
#
# Containers, readiness through the local proxy AND through the public URL,
# Keycloak issuer, ingress (Funnel / tunnel / certificate), disk, last backup,
# and conflicts with other programs or containers on this server.
# Exit code 0 = everything OK, 1 = at least one FAIL.
set -uo pipefail
# shellcheck source=SCRIPTDIR/lib/common.sh
. "$(dirname "$0")/lib/common.sh"
# shellcheck source=SCRIPTDIR/lib/checks.sh
. "$(dirname "$0")/lib/checks.sh"
case "${1:-}" in -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;; esac

load_config
problems=0
bad() { fail "$*"; problems=$((problems + 1)); }

step "Containers ($COMPOSE_PROJECT_NAME)"
for svc in postgres backend keycloak; do
  state="$(container_health "$COMPOSE_PROJECT_NAME-$svc")"
  if [ "$state" = healthy ] || { [ "$svc" = backend ] && [ "$state" = running ]; }; then ok "$svc: $state"; else bad "$svc: $state"; fi
done
case "$COMPOSE_PROFILES" in
  *public-proxy*) proxy_name=proxy-public ;;
  *) proxy_name=proxy ;;
esac
state="$(container_health "$COMPOSE_PROJECT_NAME-$proxy_name")"
[ "$state" = healthy ] && ok "$proxy_name: $state" || bad "$proxy_name: $state"
if [ "$INGRESS" = cloudflared ]; then
  state="$(container_health "$COMPOSE_PROJECT_NAME-cloudflared")"
  [ "$state" = running ] && ok "cloudflared: running" || bad "cloudflared: $state"
fi

step "Deployed commit"
# The commit each running image was built from (deploy.sh APP_COMMIT; audit 2026-12-12 annex 14), against this checkout.
head="$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || echo unknown)"
show_commit() {
  case "$2" in
    "") say "  $1: no commit recorded (built before this check existed, or outside a git checkout)" ;;
    unknown) say "  $1: commit unknown (built outside a git checkout)" ;;
    "$head") ok "$1: $2 (this checkout)" ;;
    *) warn "$1: $2, this checkout is $head (./scripts/deploy.sh deploys it)" ;;
  esac
}
show_commit backend "$(docker inspect -f '{{ index .Config.Labels "org.opencontainers.image.revision" }}' "$COMPOSE_PROJECT_NAME-backend" 2>/dev/null || true)"
[ "$FRONTEND_MODE" != selfhost ] || show_commit "frontend (/version.json)" "$(proxy_version_commit "$PUBLIC_HOST")"

step "Readiness"
code="$(backend_get_status /api/health/ready)"
[ "$code" = 200 ] && ok "backend /api/health/ready: 200" || bad "backend /api/health/ready: $code (503 = database down or not migrated)"
if [ "$INGRESS" != caddy ]; then
  code="$(proxy_status "$API_HOST" /api/health/ready)"
  [ "$code" = 200 ] && ok "proxy $(local_proxy_url) -> backend: 200" || bad "proxy $(local_proxy_url): $code"
  code="$(proxy_status "$AUTH_HOST" "/auth/realms/$KEYCLOAK_REALM")"
  [ "$code" = 200 ] && ok "proxy -> Keycloak realm $KEYCLOAK_REALM: 200" || bad "proxy -> Keycloak realm: $code (run ./scripts/keycloak-apply.sh?)"
  code="$(proxy_status "$AUTH_HOST" /auth/admin/)"
  [ "$code" = 404 ] && ok "admin console blocked on the public side (404)" || bad "admin console answers $code on the public side (expected 404)"
fi

step "Admin console from the tailnet (KC_ADMIN_VIA_TAILSCALE)"
case "$KC_ADMIN_GATE_STATE" in
  on) ok "ON for ${KC_ADMIN_TAILSCALE_LOGIN} on the tailnet-only listener https://${PUBLIC_HOST}:${KC_ADMIN_TAILNET_PORT}/auth/admin/ (tailscale serve -> $(admin_proxy_url)); always 404 on the public URL"
      code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H "Host: $PUBLIC_HOST" -H 'X-Forwarded-Proto: https' "$(admin_proxy_url)/auth/admin/" 2>/dev/null || true)"
      [ "$code" = 404 ] && ok "tailnet admin listener $(admin_proxy_url): 404 without the owner's identity" \
        || bad "tailnet admin listener $(admin_proxy_url)/auth/admin/ without identity: ${code:-000} (expected 404)"
      # A3: the public proxy has no header exception; the owner's own identity must get 404 there too.
      code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -H "Host: $PUBLIC_HOST" -H 'X-Forwarded-Proto: https' \
        -H "Tailscale-User-Login: ${KC_ADMIN_TAILSCALE_LOGIN%%,*}" "$(local_proxy_url)/auth/admin/" 2>/dev/null || true)"
      [ "$code" = 404 ] && ok "public proxy $(local_proxy_url): 404 for the admin console even with the owner's identity" \
        || bad "public proxy $(local_proxy_url)/auth/admin/ with the owner's identity: ${code:-000} (expected 404, A3)" ;;
  off) ok "OFF (KC_ADMIN_VIA_TAILSCALE=false): the console is closed for everyone" ;;
  *) kc_admin_gate_warnings ;;
esac

step "Public URLs (from this server)"
code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$API_PUBLIC_URL/health/ready" || true)"
[ "$code" = 200 ] && ok "$API_PUBLIC_URL/health/ready: 200" || bad "$API_PUBLIC_URL/health/ready: ${code:-000}"
issuer="$(curl -s --max-time 15 "$KC_PUBLIC_URL/realms/$KEYCLOAK_REALM/.well-known/openid-configuration" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["issuer"])' 2>/dev/null || true)"
[ "$issuer" = "$KC_PUBLIC_URL/realms/$KEYCLOAK_REALM" ] && ok "issuer: $issuer" || bad "issuer: '${issuer:-unreachable}' (expected $KC_PUBLIC_URL/realms/$KEYCLOAK_REALM)"
say "  (from outside, check with your phone on mobile data, or an uptime monitor on $API_PUBLIC_URL/health/ready)"

step "Frontend (FRONTEND_MODE=$FRONTEND_MODE)"
if [ "$FRONTEND_MODE" = selfhost ]; then
  # Through the local proxy (this server's own container), then the public URL (Funnel).
  code="$(proxy_status "$PUBLIC_HOST" /index.html)"
  [ "$code" = 200 ] && ok "proxy serves /index.html: 200" || bad "proxy /index.html: $code (the proxy image must carry the build: ./scripts/deploy.sh)"
  code="$(proxy_status "$PUBLIC_HOST" /trip-edit.html)"
  [ "$code" = 200 ] && ok "proxy serves /trip-edit.html: 200" || bad "proxy /trip-edit.html: $code"
  hdrs="$(curl -sI --max-time 15 "https://$PUBLIC_HOST/index.html" 2>/dev/null | tr -d '\r' || true)"
  case "$hdrs" in HTTP/*" 200"*) ok "https://$PUBLIC_HOST/index.html: 200" ;; *) bad "https://$PUBLIC_HOST/index.html did not answer 200 from this server (Funnel? ./scripts/funnel.sh enable)" ;; esac
  printf '%s\n' "$hdrs" | grep -qi '^x-content-type-options: nosniff' && ok "nosniff header present" || bad "X-Content-Type-Options: nosniff missing on the home page"
  printf '%s\n' "$hdrs" | grep -qi '^content-security-policy:.*frame-ancestors' && ok "CSP header with frame-ancestors present" || bad "CSP header (frame-ancestors) missing on the home page"
  [ -z "${FRONTEND_PAGES_URL:-}" ] || say "  the old Pages site stays registered in Keycloak and CORS (FRONTEND_PAGES_ALSO=true): $FRONTEND_PAGES_URL"
else
  say "  GitHub Pages serves the site: $FRONTEND_ORIGIN$FRONTEND_BASE_PATH/ (to host it on this server: docs/SELF-HOSTING.md 'Hosting the frontend on this server')"
fi

step "E-mail (one sender for Keycloak and the backend)"
mail_status_report

step "Ingress: $INGRESS"
case "$INGRESS" in
  funnel)
    if command -v tailscale >/dev/null; then
      tailscale funnel status 2>/dev/null | sed 's/^/  /' || warn "could not read 'tailscale funnel status' (try with sudo)"
    else
      bad "tailscale is not installed"
    fi ;;
  cloudflared)
    n="$(docker logs --since 24h "$COMPOSE_PROJECT_NAME-cloudflared" 2>&1 | grep -c 'Registered tunnel connection' || true)"
    [ "${n:-0}" -gt 0 ] && ok "tunnel connections registered in the last 24h: $n" || bad "no tunnel connection in the last 24h (check CLOUDFLARE_TUNNEL_TOKEN)" ;;
  caddy)
    for h in "$API_HOST" "$AUTH_HOST"; do
      end="$(echo | openssl s_client -connect 127.0.0.1:443 -servername "$h" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)"
      [ -n "$end" ] && ok "certificate $h valid until $end" || bad "no certificate served for $h"
    done ;;
esac

step "Disk and backups"
df -h / "$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || echo /var/lib/docker)" 2>/dev/null | awk 'NR==1 || !seen[$0]++' | sed 's/^/  /'
use="$(df --output=pcent / | tail -1 | tr -dc 0-9)"
[ "${use:-0}" -lt 90 ] || bad "root disk is ${use}% full"
# Warns (never fails) when the newest backup is older than BACKUP_MAX_AGE_H (36) or there is no off-site copy.
backup_health_report "$BACKUP_DIR"
mapfile -t ids < <(docker ps -q --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME")
[ "${#ids[@]}" -eq 0 ] || docker stats --no-stream --format '  {{.Name}}: mem {{.MemUsage}} cpu {{.CPUPerc}}' "${ids[@]}" 2>/dev/null

# OBS-02 / RECOVERY-ALERT-01: counts from the backend's JSON logs; a recovery-client anomaly is a failure.
if command -v jq >/dev/null 2>&1; then
  "$SELFHOST_DIR/scripts/logs-report.sh" --since 24h
  case $? in
    0) ;;
    1) problems=$((problems + 1)) ;;
    *) warn "log report unavailable (see above)" ;;
  esac
else
  step "Log report"
  warn "jq is not installed: no log report (sudo apt install jq)"
fi

step "Conflicts with other things on this server"
ours="$(our_published_ports)"
for port in $(planned_host_ports); do
  if printf '%s\n' "$ours" | grep -qx "$port"; then ok "port $port: ours"
  elif port_in_use "$port"; then bad "port $port: used by another program (change it in .env)"
  else warn "port $port: free (stack not running?)"; fi
done
foreign="$(foreign_name_conflicts)"
[ -z "$foreign" ] && ok "no foreign containers with our names" || bad "containers from another project use our names: $foreign"
others="$(docker ps --format '{{.Names}} {{.Label "com.docker.compose.project"}}' \
  | awk -v p="$COMPOSE_PROJECT_NAME" '$2 != p {printf "%s ", $1}')"
say "  other containers (left alone): ${others:-none}"
say "  backend log summary (5xx, 429, rejected tokens, slow routes): ./scripts/logs-report.sh [--since 7d]"

say ""
if [ "$problems" -eq 0 ]; then ok "All checks passed."; exit 0; fi
fail "$problems check(s) failed - see docs/SELF-HOSTING.md 'Troubleshooting'."
exit 1
