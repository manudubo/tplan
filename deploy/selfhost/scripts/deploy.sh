#!/usr/bin/env bash
# Build and (re)start the TravelMap stack. Safe to run any number of times:
# a second run with nothing changed rebuilds from cache, applies no
# migration and restarts nothing.
#
#   ./scripts/deploy.sh             # build, migrate, start, wait until ready
#   ./scripts/deploy.sh --dry-run   # only print what would run
#   ./scripts/deploy.sh --no-build  # reuse the images already built
#   ./scripts/deploy.sh --no-smoke  # do not run ./scripts/smoke.sh at the end
#
# Steps: config + port checks -> build -> postgres -> db:preflight ->
#        db:migrate -> start everything -> wait for /api/health/ready (and, with
#        FRONTEND_MODE=selfhost, for the frontend the proxy serves) -> smoke test
#
# The final smoke test only warns when it fails (the first deployment needs
# keycloak-apply.sh and funnel.sh afterwards); update.sh makes it fatal.
set -euo pipefail
# shellcheck source=SCRIPTDIR/lib/common.sh
. "$(dirname "$0")/lib/common.sh"
# shellcheck source=SCRIPTDIR/lib/checks.sh
. "$(dirname "$0")/lib/checks.sh"

BUILD=1
SMOKE=1
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --no-build) BUILD=0; shift ;;
    --no-smoke) SMOKE=0; shift ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument '$1' (see --help)" ;;
  esac
done

step "Checking configuration"
load_config
require_secrets
missing=()
for name in MAIL_FROM_ADDRESS NOMINATIM_CONTACT; do
  [ -n "${!name:-}" ] || missing+=("${name/MAIL_FROM_ADDRESS/MAIL_FROM}")
done
case "${EMAIL_PROVIDER:-}" in
  resend) [ -n "${RESEND_API_KEY:-}" ] || missing+=(RESEND_API_KEY) ;;
  smtp|'') [ -n "${SMTP_HOST:-}" ] && [ -n "${SMTP_USER:-}" ] && [ -n "${SMTP_PASS:-}" ] || missing+=("SMTP_HOST/SMTP_USER/SMTP_PASS") ;;
esac
[ "${#missing[@]}" -eq 0 ] || die "Fill these in .env first: ${missing[*]}"
command -v docker >/dev/null || die "Docker is not installed (see docs/SELF-HOSTING.md step 1)."
docker compose version >/dev/null 2>&1 || die "The docker compose plugin is missing."
ok "HOST_MODE=$HOST_MODE INGRESS=$INGRESS"
ok "API:      $API_PUBLIC_URL"
ok "Keycloak: $KC_PUBLIC_URL"
case "$KC_ADMIN_GATE_STATE" in
  on) ok "Admin console from the tailnet: ON for ${KC_ADMIN_TAILSCALE_LOGIN} (proxy and Keycloak are recreated when this changes)" ;;
  off) ok "Admin console from the tailnet: OFF (KC_ADMIN_VIA_TAILSCALE=false)" ;;
  *) kc_admin_gate_warnings ;;
esac
if [ "$FRONTEND_MODE" = selfhost ]; then
  ok "Frontend: served here, https://$PUBLIC_HOST/ (FRONTEND_MODE=selfhost; same origin as API and Keycloak)"
else
  ok "Frontend: GitHub Pages ($FRONTEND_ORIGIN${FRONTEND_BASE_PATH}/), FRONTEND_MODE=pages"
fi

conflicts="$(foreign_name_conflicts)"
[ -z "$conflicts" ] || die "Containers with our names belong to another project: $conflicts. Set COMPOSE_PROJECT_NAME in .env to something else."
check_port_conflicts || die "Port conflict (see above)."
ok "Ports free: $(planned_host_ports | tr '\n' ' ')(all on 127.0.0.1 unless INGRESS=caddy)"

if [ "$BUILD" = 1 ]; then
  step "Building images (first time: several minutes)"
  images=(backend keycloak migrate)
  # FRONTEND_MODE=selfhost: the frontend is built into the proxy image (Vite, base /, /api and /auth
  # relative); an unchanged frontend is a cache hit and the proxy container is not recreated.
  [ "$FRONTEND_MODE" != selfhost ] || images+=(proxy)
  # Deployed commit (audit 2026-12-12 annex 14): image label and start log of the backend, /version.json of the
  # self-hosted frontend. Compose passes it as the APP_COMMIT build arg; outside a git checkout it is "unknown".
  # shellcheck disable=SC2155  # a failing git is already absorbed by `|| true`; the value is never empty-checked by status
  export APP_COMMIT="$(git -C "$REPO_DIR" rev-parse HEAD 2>/dev/null || true)"
  [ -n "$APP_COMMIT" ] && ok "Building commit $APP_COMMIT" || warn "Not a git checkout: the images will report commit \"unknown\""
  run compose build "${images[@]}"
fi

step "Starting Postgres"
run compose up -d postgres
[ "$DRY_RUN" = 1 ] || wait_healthy "$COMPOSE_PROJECT_NAME-postgres" 120
ok "Postgres healthy"

step "Database pre-flight checks"
run compose run --rm --no-deps migrate npm run db:preflight
before="$(applied_migrations)"

step "Applying database migrations"
run compose run --rm --no-deps migrate npm run db:migrate
after="$(applied_migrations)"
if [ "$before" != "$after" ]; then
  ok "Applied $((after - before)) new migration(s) ($after total)"
else
  ok "Database already up to date ($after migrations)"
fi

step "Starting all services"
# Only containers whose image or settings changed are recreated.
run compose up -d --remove-orphans
if [ "$before" != "$after" ] && [ "$DRY_RUN" != 1 ]; then
  # The schema check is cached for 30 s; restart so the new schema is used now.
  run compose restart backend
fi

if [ "$DRY_RUN" = 1 ]; then
  ok "Dry run finished; nothing was changed."
  exit 0
fi

step "Waiting for services"
wait_healthy "$COMPOSE_PROJECT_NAME-keycloak" 300
ok "Keycloak healthy"
wait_backend_ready 120
ok "Backend ready (/api/health/ready = 200)"
case "$COMPOSE_PROFILES" in
  *local-proxy*)
    if wait_for_ready "$API_HOST" /api/health/ready 60; then
      ok "Reverse proxy OK: $(local_proxy_url)/api/health/ready -> 200"
    else
      die "Backend is ready but the proxy on $(local_proxy_url) does not answer. Logs: ./scripts/compose.sh logs --tail=50 proxy"
    fi ;;
esac
if [ "$FRONTEND_MODE" = selfhost ]; then
  # The proxy answers /api, so check its last handle too: the build is in the image and served.
  if wait_for_ready "$PUBLIC_HOST" /index.html 60 && [ "$(proxy_status "$PUBLIC_HOST" /trip-edit.html)" = 200 ]; then
    ok "Frontend served by the proxy: /index.html and /trip-edit.html -> 200"
  else
    die "The proxy does not serve the frontend (/index.html, /trip-edit.html). Is the proxy image the one with the build? ./scripts/compose.sh ps; ./scripts/compose.sh logs --tail=50 proxy"
  fi
  # Keep this build's hashed files after the next deploy (30 days), for pages opened before it: the proxy serves a
  # file its own build lacks from this copy (caddy/frontend-selfhost.caddy, @carried). Best effort: a failure only
  # means a page left open across the next deploy may need a reload, as before.
  if run compose exec -T proxy sh -c 'mkdir -p /srv/frontend-previous/assets && cp -a /srv/frontend/assets/. /srv/frontend-previous/assets/ && find /srv/frontend-previous/assets -type f -mtime +30 -delete'; then
    ok "This build's /assets/ kept for pages opened before the next deploy"
  else
    warn "Could not keep this build's /assets/ in the frontend_previous volume; pages open across the next deploy may need a reload."
  fi
fi

if [ "$SMOKE" = 1 ]; then
  step "Smoke test of the live site"
  if ! "$SELFHOST_DIR/scripts/smoke.sh"; then
    warn "Smoke test failed (see above). Expected on a first deployment until keycloak-apply.sh and funnel.sh ran; otherwise fix and re-run ./scripts/smoke.sh."
  fi
fi

step "Done"
say "Next steps (first deployment only):"
say "  1. ./scripts/keycloak-apply.sh      # create/update the japan-trip realm"
if [ "$INGRESS" = funnel ]; then
  say "  2. ./scripts/funnel.sh enable        # publish https://$PUBLIC_HOST on the internet"
fi
say "  Then check everything with: ./scripts/status.sh"
