#!/usr/bin/env bash
# REG-06: the per-IP sign-up throttle, end to end through the REAL production Caddy snippets
# (deploy/selfhost/caddy/snippets.caddy + single-host.Caddyfile), the real backend gate
# (backend/src/routes/signup-gate.ts) and a real Keycloak registration form.
#
#   KC_URL=http://127.0.0.1:8080 KC_STRIP_AUTH=1 bash deploy/selfhost/tests/signup-throttle.test.sh
#
# Needs: a running Keycloak with the japan-trip realm and registration_allowed=true (the realm of
# scripts/ci/keycloak-flow.sh with REGISTRATION_ENABLED), a `caddy` binary (CADDY_BIN, PATH, or
# Docker for CADDY_IMAGE), node + the backend's dependencies. No Postgres: the gate never touches
# the database. Ports: PROXY_PORT (default 28099), API_PORT (default 28787).
#
#   KC_URL         Keycloak base URL (default http://127.0.0.1:8080)
#   KC_STRIP_AUTH  1 when that Keycloak serves at "/" (CI, dev mode) instead of "/auth" (the kit):
#                  the proxy then strips the /auth prefix, nothing else differs from production
#   KC_REALM       realm (default japan-trip)
#   LIMIT          SIGNUP_THROTTLE_LIMIT for the run (default 3: fast); the default of 10 is a unit test
#
# The script starts and stops its own backend and Caddy; it submits only INVALID (empty) sign-up
# forms, so no account is ever created. Nothing in Keycloak is changed.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
KC_URL="${KC_URL:-http://127.0.0.1:8080}"
KC_REALM="${KC_REALM:-japan-trip}"
PROXY_PORT="${PROXY_PORT:-28099}"
API_PORT="${API_PORT:-28787}"
LIMIT="${LIMIT:-3}"
WORK="$(mktemp -d)"
pids=()
cleanup() { for p in "${pids[@]:-}"; do [ -n "$p" ] && kill -- "-$p" 2>/dev/null || kill "$p" 2>/dev/null; done; if [ "${KEEP_WORK:-0}" = 1 ]; then echo "kept $WORK"; else rm -rf "$WORK"; fi; }
trap cleanup EXIT
pass=0; failn=0
t_ok() { printf 'ok   %s\n' "$1"; pass=$((pass + 1)); }
t_fail() { printf 'FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '     %s\n' "$2"; failn=$((failn + 1)); }
expect_eq() { if [ "$2" = "$3" ]; then t_ok "$1"; else t_fail "$1" "expected '$2', got '$3'"; fi; }
expect_has() { case "$3" in *"$2"*) t_ok "$1" ;; *) t_fail "$1" "missing '$2' in: $3" ;; esac; }
die() { echo "ERROR: $*" >&2; exit 2; }

CADDY="${CADDY_BIN:-$(command -v caddy || true)}"
[ -n "$CADDY" ] || die "no caddy binary (set CADDY_BIN; CI downloads it from the official release)"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$KC_URL/realms/$KC_REALM" || true)" != 000 ] || die "Keycloak not reachable at $KC_URL"

# --- the real Caddy config, with only the upstream addresses (and, optionally, the /auth prefix) pointed at localhost
mkdir -p "$WORK/caddy"
kc_host="${KC_URL#*://}"
sed -e "s#keycloak:8080#$kc_host#" -e "s#backend:8787#127.0.0.1:$API_PORT#g" \
    -e "s#/etc/caddy/snippets.caddy#$WORK/caddy/snippets.caddy#" "$REPO/deploy/selfhost/caddy/snippets.caddy" > "$WORK/caddy/snippets.caddy"
if [ "${KC_STRIP_AUTH:-0}" = 1 ]; then
  sed -i "s#^\treverse_proxy $kc_host {#\turi strip_prefix /auth\n\treverse_proxy $kc_host {#" "$WORK/caddy/snippets.caddy"
fi
cp "$REPO/deploy/selfhost/caddy/frontend-pages.caddy" "$WORK/caddy/frontend-pages.caddy"
# The tailnet-only admin listener (:8081, A3) is dropped: this test needs only the public site, and a
# fixed port must never be bound on a CI host.
sed -e "s#/etc/caddy/snippets.caddy#$WORK/caddy/snippets.caddy#" -e "s#/etc/caddy/frontend-#$WORK/caddy/frontend-#" -e "s#^:80 {#:$PROXY_PORT {#" \
    -e '/^:8081 {/,/^}/d' "$REPO/deploy/selfhost/caddy/single-host.Caddyfile" > "$WORK/caddy/single-host.Caddyfile"
PUBLIC_HOST=signup-test.example.ts.net "$CADDY" validate --config "$WORK/caddy/single-host.Caddyfile" --adapter caddyfile >"$WORK/validate.log" 2>&1 \
  || { cat "$WORK/validate.log"; die "the rendered Caddyfile does not validate"; }

# --- real backend (dev entry point; the gate needs no database), own port
( cd "$REPO/backend" && ENVIRONMENT=development PORT="$API_PORT" SIGNUP_THROTTLE_LIMIT="$LIMIT" SIGNUP_THROTTLE_WINDOW_MIN=15 \
    exec setsid npx tsx src/dev.ts >"$WORK/backend.log" 2>&1 & echo $! > "$WORK/backend.pid" )
pids+=("$(cat "$WORK/backend.pid")")
for _ in $(seq 1 60); do [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$API_PORT/api/health" || true)" = 200 ] && break; sleep 1; done
[ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$API_PORT/api/health" || true)" = 200 ] || { tail -n 20 "$WORK/backend.log"; die "backend did not start"; }

( cd "$WORK" && PUBLIC_HOST=signup-test.example.ts.net exec setsid "$CADDY" run --config "$WORK/caddy/single-host.Caddyfile" --adapter caddyfile >"$WORK/caddy.log" 2>&1 & echo $! > "$WORK/caddy.pid" )
pids+=("$(cat "$WORK/caddy.pid")")
P="http://127.0.0.1:$PROXY_PORT"
for _ in $(seq 1 30); do [ "$(curl -s -o /dev/null -w '%{http_code}' "$P/nothing" || true)" = 404 ] && break; sleep 1; done

# --- the registration form, fetched through the proxy (a cookie jar per client)
CH="E2E-signup-throttle-challenge-0123456789abcdefg"
FORM_URL="$P/auth/realms/$KC_REALM/protocol/openid-connect/registrations?client_id=japan-trip-frontend&response_type=code&scope=openid&redirect_uri=http%3A%2F%2Flocalhost%3A5173%2Ftplan%2Fdashboard.html&code_challenge=$CH&code_challenge_method=S256"
fetch_form() { # jar xff -> action URL (HTML-unescaped) on stdout
  local jar="$1" xff="${2:-}" html
  html="$(curl -s -c "$jar" -b "$jar" ${xff:+-H "X-Forwarded-For: $xff"} -L "$FORM_URL")"
  # Keycloak writes its own base URL into the form; the browser would send it through the proxy.
  local path
  path="$(printf '%s' "$html" | grep -o 'action="[^"]*login-actions/registration[^"]*"' | head -1 | sed -e 's/^action="//' -e 's/"$//' -e 's/&amp;/\&/g' -e 's#^https\{0,1\}://[^/]*##')"
  [ -n "$path" ] || return 0
  case "$path" in /auth/*) ;; *) [ "${KC_STRIP_AUTH:-0}" = 1 ] && path="/auth$path" ;; esac
  printf '%s%s' "$P" "$path"
}
post_signup() { # jar action xff -> "status|retry-after|body-head"
  local jar="$1" action="$2" xff="${3:-}" out
  out="$(curl -s -D "$WORK/h" -o "$WORK/b" -w '%{http_code}' -c "$jar" -b "$jar" ${xff:+-H "X-Forwarded-For: $xff"} \
    --data-urlencode 'email=' --data-urlencode 'firstName=' --data-urlencode 'lastName=' "$action")"
  printf '%s|%s|%s' "$out" "$(grep -i '^retry-after:' "$WORK/h" | tr -d '\r' | awk '{print $2}')" "$(head -c 70 "$WORK/b" | tr -d '\n')"
}

A1="$(fetch_form "$WORK/a.jar")"
[ -n "$A1" ] || die "no registration form from $FORM_URL (is registration_allowed=true in realm $KC_REALM?)"
t_ok "the registration form loads through the proxy (GET is never gated)"

# 1: the first LIMIT submissions reach Keycloak (it answers 200 with a validation error or 3xx; never 429/5xx)
ok_all=1; last=""
for i in $(seq 1 "$LIMIT"); do
  last="$(post_signup "$WORK/a.jar" "$A1")"; s="${last%%|*}"
  case "$s" in 404|429|5??|000) ok_all=0; t_fail "attempt $i of $LIMIT reaches Keycloak" "$last" ;; esac
done
[ "$ok_all" = 1 ] && t_ok "the first $LIMIT sign-up submissions reach Keycloak"

# 2: the next one is answered by the proxy: 429, Retry-After <= window, plain-text body
r="$(post_signup "$WORK/a.jar" "$A1")"
expect_eq "submission $((LIMIT + 1)) from the same address is 429" 429 "${r%%|*}"
ra="$(printf '%s' "$r" | cut -d'|' -f2)"
if [ -n "$ra" ] && [ "$ra" -ge 1 ] && [ "$ra" -le 900 ]; then t_ok "Retry-After is within the window ($ra s)"; else t_fail "Retry-After within 1..900 s" "got '$ra'"; fi
expect_has "the 429 body is human readable" "Too many sign-up attempts" "$r"

# 3: the form itself stays reachable while blocked (only the POST is gated)
expect_eq "GET of the form still works for a blocked address" 200 "$(curl -s -o /dev/null -w '%{http_code}' -L "$FORM_URL")"

# 4: another client address is unaffected (X-Forwarded-For from a private peer is trusted, right-to-left)
B1="$(fetch_form "$WORK/b.jar" 198.51.100.20)"
r="$(post_signup "$WORK/b.jar" "$B1" 198.51.100.20)"
case "${r%%|*}" in 404|429|5??|000) t_fail "a different address is not throttled" "$r" ;; *) t_ok "a different address is not throttled (${r%%|*})" ;; esac

# 5: spoofing: a client-chosen leftmost X-Forwarded-For entry does not buy a fresh bucket
for _ in $(seq 1 "$LIMIT"); do post_signup "$WORK/b.jar" "$B1" 198.51.100.20 >/dev/null; done
r="$(post_signup "$WORK/b.jar" "$B1" "203.0.113.200, 198.51.100.20")"
expect_eq "prepending a fake client IP does not reset the bucket" 429 "${r%%|*}"

# 6: the gate is not published: not under the proxy, and the admin paths are still hidden
expect_eq "/internal/signup-gate is not reachable through the proxy" 404 "$(curl -s -o /dev/null -w '%{http_code}' -H 'X-Signup-Client: 203.0.113.1' "$P/internal/signup-gate")"
expect_eq "/api/internal/signup-gate does not exist" 404 "$(curl -s -o /dev/null -w '%{http_code}' -H 'X-Signup-Client: 203.0.113.1' "$P/api/internal/signup-gate")"
expect_eq "/auth/admin is still hidden" 404 "$(curl -s -o /dev/null -w '%{http_code}' "$P/auth/admin/master/console/")"

# 7: sign-in endpoints are not gated (a different path on the same realm)
c="$(curl -s -o /dev/null -w '%{http_code}' -X POST -c "$WORK/a.jar" -b "$WORK/a.jar" "$P/auth/realms/$KC_REALM/login-actions/authenticate?session_code=x&execution=y&client_id=japan-trip-frontend&tab_id=z")"
case "$c" in 429|502|000) t_fail "login-actions/authenticate is not gated" "got $c" ;; *) t_ok "login-actions/authenticate is not gated ($c)" ;; esac

# 8: backend down -> only sign-up submissions fail (502); the form and everything else keep working
kill -- "-${pids[0]}" 2>/dev/null || kill "${pids[0]}" 2>/dev/null
sleep 1
C1="$(fetch_form "$WORK/c.jar" 198.51.100.30)"
r="$(post_signup "$WORK/c.jar" "$C1" 198.51.100.30)"
expect_eq "backend down: the sign-up POST fails closed with 502" 502 "${r%%|*}"
expect_eq "backend down: the form still loads" 200 "$(curl -s -o /dev/null -w '%{http_code}' -L "$FORM_URL")"

printf '\n%d passed, %d failed\n' "$pass" "$failn"
[ "$failn" -eq 0 ]
