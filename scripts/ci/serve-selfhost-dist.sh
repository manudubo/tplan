#!/usr/bin/env bash
# Serve a built frontend (base /) through the kit's REAL Caddy config, hermetically (HOST-FE-01):
# deploy/selfhost/caddy/{single-host.Caddyfile,snippets.caddy,frontend-selfhost.caddy} with only the
# listen port, the /srv/frontend root and the upstream addresses pointed at local things (fake
# backend and Keycloak that answer 200 JSON). Used by the CI job `e2e-selfhost`.
#
#   scripts/ci/serve-selfhost-dist.sh <dist dir> <port>   # runs in the foreground until killed
#
# Needs CADDY_BIN (or caddy on PATH), python3. Binds 127.0.0.1 only.
set -euo pipefail
DIST="$(cd "${1:?usage: serve-selfhost-dist.sh <dist dir> <port>}" && pwd)"
PORT="${2:?usage: serve-selfhost-dist.sh <dist dir> <port>}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
CADDY="${CADDY_BIN:-$(command -v caddy || true)}"
[ -n "$CADDY" ] || { echo "no caddy binary (set CADDY_BIN)" >&2; exit 1; }
WORK="$(mktemp -d)"
pids=()
cleanup() { for p in "${pids[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

for n in backend keycloak; do
  python3 -I "$REPO/deploy/selfhost/tests/frontend-fake-upstream.py" "$n" "$WORK/$n.port" "$WORK/gate.log" &
  pids+=("$!")
done
for _ in $(seq 300); do [ -s "$WORK/backend.port" ] && [ -s "$WORK/keycloak.port" ] && break; sleep 0.1; done
if ! { [ -s "$WORK/backend.port" ] && [ -s "$WORK/keycloak.port" ]; }; then echo "fake upstreams did not start within 30 s" >&2; exit 1; fi
mkdir -p "$WORK/caddy"
sed -e "s#backend:8787#127.0.0.1:$(cat "$WORK/backend.port")#g" -e "s#keycloak:8080#127.0.0.1:$(cat "$WORK/keycloak.port")#g" \
  "$REPO/deploy/selfhost/caddy/snippets.caddy" > "$WORK/caddy/snippets.caddy"
sed "s#/srv/frontend#$DIST#g" "$REPO/deploy/selfhost/caddy/frontend-selfhost.caddy" > "$WORK/caddy/frontend-selfhost.caddy"
cp "$REPO/deploy/selfhost/caddy/frontend-pages.caddy" "$WORK/caddy/"
# The tailnet-only admin listener (:8081, A3) is dropped: only the public site is served here, and a fixed
# port must never be bound on a CI host.
sed -e "s#/etc/caddy/#$WORK/caddy/#g" -e "s#^:80 {#http://127.0.0.1:$PORT, http://localhost:$PORT {#" -e '/^:8081 {/,/^}/d' \
  "$REPO/deploy/selfhost/caddy/single-host.Caddyfile" > "$WORK/caddy/single-host.Caddyfile"
cd "$WORK"
FRONTEND_MODE=selfhost PUBLIC_HOST=localhost XDG_DATA_HOME="$WORK/xdg" XDG_CONFIG_HOME="$WORK/xdgc" \
  "$CADDY" run --config "$WORK/caddy/single-host.Caddyfile" --adapter caddyfile
