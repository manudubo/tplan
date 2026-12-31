#!/usr/bin/env bash
# The whole REAL stack on one machine WITHOUT Docker: Keycloak (the distribution of the version CI pins), start-dev,
# realm applied by terraform/keycloak), Postgres 16, the migrated backend, the built frontend on :5173
# (vite preview) and a Mailpit-compatible mail sink. It is the CI stack of keycloak-flow.yml, with the
# containers replaced by local processes, so every real-stack spec runs here exactly as it does there
# (docs/design/REAL-STACK-COVERAGE.md). The glue only starts processes; Keycloak is configured by
# scripts/ci/keycloak-flow.sh apply and the backend/frontend by scripts/ci/registration-stack.sh,
# the very scripts CI runs.
#
# Usage: scripts/ci/local-real-stack.sh start|stop|status|env|clean
#
#   start   Idempotent: starts (or reuses) every component, applies the realm once, prints how to run
#           the specs. Safe to run again after a crash or a `stop`: Keycloak's realm and Postgres'
#           data survive, and only what is down is started.
#   stop    Stops every process this script started (data is kept).
#   status  One line per component: up or down.
#   env     Prints the commands that load the spec environment (no secret values are printed).
#   clean   stop, then delete the whole work directory (realm, database, secrets).
#
# Needs: Node 22 (npm ci done at the repo root and in tests/), Java 21 (Keycloak), terraform, jq,
# openssl, curl, Postgres 16 server binaries, and a Keycloak distribution of that version (KC_DIST, an unpacked
# directory, or KC_TARBALL; set KC_DOWNLOAD=1 to fetch it from GitHub releases). Postgres refuses to
# run as root, so under root it runs as the `postgres` user (created when missing) via su.
#
# Environment (all optional):
#   LRS_DIR           work directory (default ${TMPDIR:-/tmp}/pruebamap-real-stack); must be
#                     traversable by the postgres user (not under a 700 home directory)
#   KC_DIST / KC_TARBALL / KC_DOWNLOAD   where the Keycloak distribution comes from (copied into LRS_DIR)
#   KC_PORT (8280) KC_MGMT_PORT (9200)   a second Keycloak never collides with a shared one on :8080
#   PG_PORT (55432) PG_BIN (/usr/lib/postgresql/16/bin)
#   API_PORT (8787) MAIL_SMTP_PORT (11025) MAIL_HTTP_PORT (18125)
#   The frontend preview stays on :5173: that is the redirect URI the realm registers.
#
# Secrets (Keycloak admin password, client secrets, OTP secret) are generated per work directory into
# mode-600 files and are never printed or put on a command line; Postgres listens on 127.0.0.1 only.
set -euo pipefail

die() { echo "ERROR: $*" >&2; exit 1; }
say() { echo "[local-real-stack] $*"; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LRS_DIR="${LRS_DIR:-${TMPDIR:-/tmp}/pruebamap-real-stack}"
KC_PORT="${KC_PORT:-8280}"
KC_MGMT_PORT="${KC_MGMT_PORT:-9200}"
PG_PORT="${PG_PORT:-55432}"
PG_BIN="${PG_BIN:-/usr/lib/postgresql/16/bin}"
API_PORT="${API_PORT:-8787}"
MAIL_SMTP_PORT="${MAIL_SMTP_PORT:-11025}"
MAIL_HTTP_PORT="${MAIL_HTTP_PORT:-18125}"
# The Keycloak version CI runs (keycloak-flow.sh pins the image tag): one source of truth.
# The tag only: once the image is pinned (keycloak:26.8.1@sha256:...) the digest is not part of the version.
KC_VERSION="${KC_VERSION:-$(sed -n 's/^KC_IMAGE=".*keycloak:\([^@"]*\).*"$/\1/p' "$REPO/scripts/ci/keycloak-flow.sh")}"
[ -n "$KC_VERSION" ] || die "cannot read the Keycloak version from keycloak-flow.sh"
KC_HOME="$LRS_DIR/keycloak"
PGDATA="$LRS_DIR/pg/data"
export KC_WORK="$LRS_DIR/work"
export KC_PORT KC_MGMT_PORT API_PORT
export MAILPIT_SMTP_PORT="$MAIL_SMTP_PORT" MAILPIT_HTTP_PORT="$MAIL_HTTP_PORT"
KC_URL="http://localhost:${KC_PORT}"

http_ok() { [ "$(curl -s -o /dev/null -m 3 -w '%{http_code}' "$1" || true)" = "200" ]; }
wait_http() { # url tries
  for _ in $(seq 1 "$2"); do http_ok "$1" && return 0; sleep 1; done
  return 1
}
pid_alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }
kill_group() { # pidfile: setsid made the process a group leader
  local pid
  [ -f "$1" ] || return 0
  pid="$(cat "$1")"
  kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true
  rm -f "$1"
}
as_pg() { # run a command as the postgres user (root only), else directly
  if [ "$(id -u)" = "0" ]; then su -s /bin/bash postgres -c "cd / && $*"; else bash -c "$*"; fi
}

need() { command -v "$1" >/dev/null 2>&1 || die "missing $1"; }

# --- mail sink ---------------------------------------------------------------
start_mail() {
  if http_ok "http://127.0.0.1:${MAIL_HTTP_PORT}/api/v1/messages"; then say "mail sink up"; return; fi
  ( cd "$REPO" && setsid node scripts/ci/mail-sink.mjs "$MAIL_SMTP_PORT" "$MAIL_HTTP_PORT" >"$LRS_DIR/mail-sink.log" 2>&1 & echo $! > "$LRS_DIR/mail-sink.pid" )
  wait_http "http://127.0.0.1:${MAIL_HTTP_PORT}/api/v1/messages" 20 || die "mail sink did not start (see $LRS_DIR/mail-sink.log)"
  say "mail sink up (smtp :${MAIL_SMTP_PORT}, http :${MAIL_HTTP_PORT})"
}

# --- Postgres ----------------------------------------------------------------
pg_ready() { "$PG_BIN/pg_isready" -q -h 127.0.0.1 -p "$PG_PORT"; }
start_pg() {
  [ -x "$PG_BIN/initdb" ] || die "no Postgres server binaries in PG_BIN=$PG_BIN"
  if pg_ready; then say "postgres up"; return; fi
  if [ "$(id -u)" = "0" ]; then id postgres >/dev/null 2>&1 || useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin postgres; fi
  mkdir -p "$LRS_DIR/pg"
  if [ "$(id -u)" = "0" ]; then chown postgres "$LRS_DIR/pg"; fi
  if [ ! -f "$PGDATA/PG_VERSION" ]; then
    # Loopback-only trust auth: the cluster is a throwaway on 127.0.0.1 and holds test data only.
    as_pg "'$PG_BIN/initdb' -D '$PGDATA' --auth=trust -U postgres -E UTF8 >'$LRS_DIR/pg/initdb.log' 2>&1" \
      || { tail -n 20 "$LRS_DIR/pg/initdb.log" >&2; die "initdb failed"; }
  fi
  as_pg "'$PG_BIN/pg_ctl' -D '$PGDATA' -l '$LRS_DIR/pg/postgres.log' -w -t 60 -o '-p $PG_PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=$LRS_DIR/pg -c max_connections=100' start >/dev/null" \
    || { tail -n 20 "$LRS_DIR/pg/postgres.log" >&2; die "postgres did not start"; }
  say "postgres up (127.0.0.1:${PG_PORT})"
}

# --- Keycloak ----------------------------------------------------------------
provide_kc_dist() {
  [ -x "$KC_HOME/bin/kc.sh" ] && return
  local src="${KC_DIST:-}" tarball="${KC_TARBALL:-}" tmp
  if [ -z "$src" ] && [ -z "$tarball" ]; then
    local c="$LRS_DIR/keycloak-$KC_VERSION.tar.gz"
    if [ -d "$c" ]; then src="$c"; elif [ -f "$c" ]; then tarball="$c"; fi
  fi
  if [ -z "$src" ] && [ -z "$tarball" ] && [ "${KC_DOWNLOAD:-}" = "1" ]; then
    tarball="$LRS_DIR/keycloak-$KC_VERSION.tar.gz"
    say "downloading Keycloak $KC_VERSION"
    curl -fsSL -o "$tarball" "https://github.com/keycloak/keycloak/releases/download/$KC_VERSION/keycloak-$KC_VERSION.tar.gz"
  fi
  [ -n "$src" ] || [ -n "$tarball" ] || die "no Keycloak $KC_VERSION distribution: set KC_DIST (unpacked dir), KC_TARBALL, or KC_DOWNLOAD=1"
  rm -rf "$KC_HOME"
  if [ -n "$tarball" ]; then
    tmp="$(mktemp -d "$LRS_DIR/kc-unpack.XXXXXX")"
    tar -xzf "$tarball" -C "$tmp"
    mv "$tmp"/keycloak-* "$KC_HOME"
    rmdir "$tmp"
  else
    cp -a "$src" "$KC_HOME"
  fi
  # A fresh database for this stack, never the one of the distribution it was copied from.
  rm -rf "$KC_HOME/data/h2" "$KC_HOME/data/tmp" "$KC_HOME/data/transaction-logs"
  rm -f "$KC_WORK/admin-pass" "$KC_WORK/e2e.env"
}

# The realm themes are the checkout's own, so a spec run tests the theme being edited. Every theme
# directory is linked, not one by name: the realm uses the newest clone (japan-trip-vN, set in
# terraform/keycloak/main.tf), and linking only japan-trip made `apply` fail with "theme does not
# exist on the server" once the realm moved to a -vN clone. CI mounts the whole directory the same way
# (keycloak-flow.sh: -v keycloak/themes:/opt/keycloak/themes).
link_themes() {
  local t name
  mkdir -p "$KC_HOME/themes"
  for t in "$REPO"/keycloak/themes/*/; do
    name="$(basename "$t")"
    rm -rf "${KC_HOME:?}/themes/$name"
    ln -s "$REPO/keycloak/themes/$name" "$KC_HOME/themes/$name"
  done
}

start_kc() {
  if http_ok "$KC_URL/realms/master"; then say "keycloak up ($KC_URL)"; return; fi
  provide_kc_dist
  link_themes
  if [ ! -f "$KC_WORK/admin-pass" ]; then
    printf '%s' "$(openssl rand -base64 24 | tr '+/' '-_' | tr -d '=\n')Aa1!" > "$KC_WORK/admin-pass"
  fi
  # The bootstrap admin only exists for an empty database; the password file belongs to that database.
  (
    cd "$KC_HOME"
    export KC_BOOTSTRAP_ADMIN_USERNAME=admin KC_BOOTSTRAP_ADMIN_PASSWORD
    KC_BOOTSTRAP_ADMIN_PASSWORD="$(cat "$KC_WORK/admin-pass")"
    export KC_HTTP_PORT="$KC_PORT" KC_HTTP_MANAGEMENT_PORT="$KC_MGMT_PORT"
    setsid bin/kc.sh start-dev >"$LRS_DIR/keycloak.log" 2>&1 &
    echo $! > "$LRS_DIR/keycloak.pid"
  )
  wait_http "$KC_URL/realms/master" 150 || { tail -n 30 "$LRS_DIR/keycloak.log" >&2; die "keycloak did not start"; }
  say "keycloak up ($KC_URL)"
}

apply_realm() {
  if [ -f "$KC_WORK/e2e.env" ] && http_ok "$KC_URL/realms/japan-trip"; then say "realm japan-trip already applied"; return; fi
  "$REPO/scripts/ci/keycloak-flow.sh" apply
}

# --- backend + frontend ------------------------------------------------------
start_app() {
  if http_ok "http://127.0.0.1:${API_PORT}/api/health" && http_ok "http://localhost:5173/tplan/dashboard.html"; then
    say "backend and frontend up"; return
  fi
  kill_group "$KC_WORK/backend.pid"; kill_group "$KC_WORK/preview.pid"
  # registration-stack.sh appends these two; drop stale copies from an earlier start.
  sed -i '/^E2E_API_URL=/d;/^E2E_BACKEND_LOG=/d' "$KC_WORK/e2e.env"
  REG_DATABASE_URL="postgresql://postgres@127.0.0.1:${PG_PORT}/postgres" "$REPO/scripts/ci/registration-stack.sh" start
}

write_run_env() {
  # One file to source before `npx playwright test`: the keycloak-flow.sh values plus the ones only a
  # local stack needs. Mode 600: it holds the worker and recovery client secrets.
  ( umask 077
    grep -vE '^(POSTGRES_URL|MAILPIT_URL|CI_KEYCLOAK|CI_BACKEND|SKIP_REAL_AUTH|PW_NO_WEBSERVER)=' "$KC_WORK/e2e.env" > "$LRS_DIR/run-env.sh"
    {
      printf 'MAILPIT_URL=http://127.0.0.1:%s\n' "$MAIL_HTTP_PORT"
      printf 'POSTGRES_URL=postgresql://postgres@127.0.0.1:%s/postgres\n' "$PG_PORT"
      printf 'CI_KEYCLOAK=1\nCI_BACKEND=1\nSKIP_REAL_AUTH=true\nPW_NO_WEBSERVER=1\n'
    } >> "$LRS_DIR/run-env.sh" )
}

print_usage() {
  cat <<EOF

Real stack is up:  Keycloak $KC_URL  |  backend http://localhost:${API_PORT}  |  frontend http://localhost:5173/tplan/
Run the real-stack specs (Chromium) from tests/:

  cd $REPO/tests
  set -a; . $LRS_DIR/run-env.sh; set +a
  npx playwright test e2e/real-stack-journeys.spec.ts --project=chromium --retries=0 --workers=1

(mail: the sink at http://127.0.0.1:${MAIL_HTTP_PORT} answers the Mailpit API the specs use.)
Stop with: scripts/ci/local-real-stack.sh stop
EOF
}

cmd_start() {
  for t in node npm curl jq openssl terraform java; do need "$t"; done
  umask 077
  mkdir -p "$LRS_DIR" "$KC_WORK"
  chmod 755 "$LRS_DIR"
  start_mail
  start_pg
  start_kc
  apply_realm
  start_app
  write_run_env
  print_usage
}

cmd_stop() {
  "$REPO/scripts/ci/registration-stack.sh" stop 2>/dev/null || true
  kill_group "$LRS_DIR/keycloak.pid"
  kill_group "$LRS_DIR/mail-sink.pid"
  if [ -f "$PGDATA/PG_VERSION" ]; then as_pg "'$PG_BIN/pg_ctl' -D '$PGDATA' -m fast -w stop >/dev/null 2>&1" || true; fi
  say "stopped (data kept in $LRS_DIR)"
}

cmd_status() {
  s() { if "$@" >/dev/null 2>&1; then echo up; else echo down; fi; }
  echo "keycloak   $(s http_ok "$KC_URL/realms/japan-trip")   $KC_URL"
  echo "postgres   $(s pg_ready)   127.0.0.1:${PG_PORT}"
  echo "mail sink  $(s http_ok "http://127.0.0.1:${MAIL_HTTP_PORT}/api/v1/messages")   :${MAIL_HTTP_PORT}"
  echo "backend    $(s http_ok "http://127.0.0.1:${API_PORT}/api/health")   :${API_PORT}"
  echo "frontend   $(s http_ok "http://localhost:5173/tplan/dashboard.html")   :5173"
}

cmd_env() {
  [ -f "$LRS_DIR/run-env.sh" ] || die "the stack was never started (no $LRS_DIR/run-env.sh)"
  echo "set -a; . $LRS_DIR/run-env.sh; set +a    # then: cd tests && npx playwright test e2e/<spec> --project=chromium --workers=1"
  echo "# non-secret values:"
  grep -E '^(KEYCLOAK_URL|KEYCLOAK_REALM|E2E_API_URL|MAILPIT_URL|KC_ADMIN_CLIENT_ID|KC_MASTER_ADMIN_PASSWORD_FILE|E2E_BACKEND_LOG|POSTGRES_URL|CI_KEYCLOAK|CI_BACKEND)=' "$LRS_DIR/run-env.sh"
}

cmd_clean() {
  cmd_stop
  case "$LRS_DIR" in /|"$HOME"|"$REPO") die "refusing to delete $LRS_DIR" ;; esac
  rm -rf "$LRS_DIR"
  say "removed $LRS_DIR"
}

# Sourced by local-real-stack.test.sh to test one function; run, it dispatches the command.
[ "${BASH_SOURCE[0]}" = "$0" ] || return 0
case "${1:-}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  env) cmd_env ;;
  clean) cmd_clean ;;
  *) die "usage: $0 start|stop|status|env|clean" ;;
esac
