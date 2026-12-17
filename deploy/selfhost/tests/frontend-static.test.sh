#!/usr/bin/env bash
# HOST-FE-01: the production Caddy config serving the built frontend, tested against a REAL Caddy
# with a tiny fake dist and fake upstreams (no Docker, no network, loopback only):
# deploy/selfhost/caddy/{single-host.Caddyfile,snippets.caddy,frontend-*.caddy}, rendered with only
# the upstream addresses, the listen port and the /srv/frontend root pointed at local things.
#
#   CADDY_BIN=/path/to/caddy bash deploy/selfhost/tests/frontend-static.test.sh
#   REQUIRE_CADDY=1 ...   fail instead of skipping when there is no caddy binary (CI)
#
# What it proves: MIME types, cache headers (immutable hashed bundles, revalidated html/sw/manifest),
# compression, security headers, no SPA fallback, the site's 404 page, and that /api and /auth
# (admin block, sign-up gate, trusted-proxy handling) are routed exactly as before and never
# answered by the frontend. What only a real deploy proves: the Docker image build, Funnel in front.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
WORK="$(mktemp -d)"
pids=()
cleanup() { for p in "${pids[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; rm -rf "$WORK"; }
trap cleanup EXIT
pass=0; failn=0
t_ok() { printf 'ok   %s\n' "$1"; pass=$((pass + 1)); }
t_fail() { printf 'FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '     %s\n' "$2"; failn=$((failn + 1)); }
expect_eq() { if [ "$2" = "$3" ]; then t_ok "$1"; else t_fail "$1" "expected '$2', got '$3'"; fi; }
expect_has() { case "$3" in *"$2"*) t_ok "$1" ;; *) t_fail "$1" "missing '$2' in: $3" ;; esac; }
expect_not() { case "$3" in *"$2"*) t_fail "$1" "unexpected '$2' in: $3" ;; *) t_ok "$1" ;; esac; }

CADDY="${CADDY_BIN:-$(command -v caddy || true)}"
if [ -z "$CADDY" ]; then
  if [ "${REQUIRE_CADDY:-0}" = 1 ]; then echo "FAIL no caddy binary (set CADDY_BIN)"; exit 1; fi
  echo "skip frontend-static tests (no caddy binary; set CADDY_BIN)"; exit 0
fi
command -v curl >/dev/null || { echo "FAIL curl is required"; exit 1; }
command -v python3 >/dev/null || { echo "FAIL python3 is required"; exit 1; }

free_port() { python3 -I -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }

# --- a tiny fake dist: what the Vite build emits (hashed assets/, html pages, sw.js, manifest, icons)
DIST="$WORK/dist"; mkdir -p "$DIST/assets" "$DIST/icons"
for page in index dashboard profile trip trip-edit recover tokyo; do
  printf '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \x27none\x27; script-src \x27self\x27"><title>%s</title>\n' "$page" > "$DIST/$page.html"
done
printf '<html><body><script>parent.postMessage(location.href, location.origin);</script></body></html>\n' > "$DIST/silent-check-sso.html"
python3 -I -c 'print("export const x = \"" + "a" * 4000 + "\";")' > "$DIST/assets/index-Ab12Cd34.js"
python3 -I -c 'print("body{color:red}" * 400)' > "$DIST/assets/index-Ef56Gh78.css"
printf "self.addEventListener('fetch',()=>{});\n" > "$DIST/sw.js"
printf '{"name":"Japan 2026","start_url":"./index.html","scope":"./"}\n' > "$DIST/manifest.json"
printf '\x89PNG\r\n' > "$DIST/icons/icon-192.png"
# pre-compressed sidecars, as frontend/build/precompress.mjs writes them (the bytes only need to be
# recognisable: the test reads the raw body, it does not decode it)
python3 -I -c 'print("export const y = \"" + "b" * 4000 + "\";")' > "$DIST/assets/pre-Zz99Yy88.js"
printf 'BR-SIDECAR' > "$DIST/assets/pre-Zz99Yy88.js.br"
printf 'ZST-SIDECAR' > "$DIST/assets/pre-Zz99Yy88.js.zst"
printf 'GZ-SIDECAR' > "$DIST/assets/pre-Zz99Yy88.js.gz"
printf 'RIFFxxxxWEBPVP8 ' > "$DIST/landing-photo-640.webp"
printf 'xxxxftypavifxxxx' > "$DIST/landing-photo-640.avif"
printf 'SECRET=1\n' > "$DIST/.env"
# The earlier builds' hashed files that deploy.sh keeps (frontend_previous volume, /srv/frontend-previous in the image's
# terms; the render below maps it to "$DIST-previous"). One file only the old build had, one both have with other bytes.
mkdir -p "$DIST-previous/assets"
python3 -I -c 'print(".old{color:blue}" * 400)' > "$DIST-previous/assets/todayFlag-Old11Aa.css"
printf 'OLD-BR' > "$DIST-previous/assets/todayFlag-Old11Aa.css.br"
printf 'STALE-COPY' > "$DIST-previous/assets/index-Ef56Gh78.css"
printf 'SECRET=1\n' > "$DIST-previous/assets/.env"

# --- fake upstreams
for n in backend keycloak; do
  python3 -I "$HERE/frontend-fake-upstream.py" "$n" "$WORK/$n.port" "$WORK/gate.log" &
  pids+=("$!")
done
# Wait on the condition (both port files written), not on a guess: Python can take seconds to start on a loaded runner, and
# a 5 s guess used to fall through to port 1, which failed every proxy check at once (19 in one CI run) with no hint why.
for _ in $(seq 300); do [ -s "$WORK/backend.port" ] && [ -s "$WORK/keycloak.port" ] && break; sleep 0.1; done
if ! { [ -s "$WORK/backend.port" ] && [ -s "$WORK/keycloak.port" ]; }; then echo "FAIL fake upstreams did not start within 30 s"; exit 1; fi
BP="$(cat "$WORK/backend.port")"; KP="$(cat "$WORK/keycloak.port")"
: > "$WORK/gate.log"

# --- the real Caddy files, with only addresses and paths pointed at local things
render() { # <port> <admin listener port> -> $WORK/caddy-<port>/single-host.Caddyfile
  local port="$1" aport="$2" d="$WORK/caddy-$1"
  mkdir -p "$d"
  # The generated admin gate (OWNER-ADMIN-02) is imported from /etc/caddy/generated: point it at this dir too
  # (no file there = Caddy only warns, the historic 404 for the admin paths).
  sed -e "s#backend:8787#127.0.0.1:$BP#g" -e "s#keycloak:8080#127.0.0.1:$KP#g" -e "s#/etc/caddy/generated#$d/generated#g" "$REPO/deploy/selfhost/caddy/snippets.caddy" > "$d/snippets.caddy"
  for f in "$REPO"/deploy/selfhost/caddy/frontend-*.caddy; do sed "s#/srv/frontend#$DIST#g" "$f" > "$d/$(basename "$f")"; done
  # :8081 is the tailnet-only admin listener (A3): moved to a free port like the public one.
  sed -e "s#/etc/caddy/#$d/#g" -e "s#^:80 {#:$port {#" -e "s#^:8081 {#:$aport {#" "$REPO/deploy/selfhost/caddy/single-host.Caddyfile" > "$d/single-host.Caddyfile"
}
# start_caddy <FRONTEND_MODE or empty> [admin gate login: renders the real generated gate]  -> sets CPORT (public site)
# and CAPORT (the tailnet-only admin listener, A3)
# The port is taken from the kernel and handed back before Caddy binds it, so another process can win it in between
# (a busy runner runs many jobs). That used to leave the readiness probe answering from the OTHER listener, or Caddy dead
# on "address already in use". Now: Caddy must still be alive and the answer must come from it; otherwise a new port.
start_caddy() {
  local mode="$1" attempt port aport pid
  for attempt in 1 2 3 4 5; do
    port="$(free_port)"; aport="$(free_port)"
    [ "$aport" != "$port" ] || aport="$(free_port)"
    render "$port" "$aport"
    if [ -n "${2:-}" ]; then
      mkdir -p "$WORK/caddy-$port/generated"
      KC_ADMIN_GATE_STATE=on KC_ADMIN_TAILSCALE_LOGIN="$2" bash -c '. "$1/deploy/selfhost/scripts/lib/common.sh" && kc_admin_gate_content' _ "$REPO" > "$WORK/caddy-$port/generated/kc-admin.caddy"
    fi
    ( cd "$WORK" && exec env ${mode:+FRONTEND_MODE="$mode"} PUBLIC_HOST=box.example.ts.net XDG_DATA_HOME="$WORK/xdg" XDG_CONFIG_HOME="$WORK/xdgc" \
        "$CADDY" run --config "$WORK/caddy-$port/single-host.Caddyfile" --adapter caddyfile >"$WORK/caddy-$port.log" 2>&1 ) &
    pid="$!"
    pids+=("$pid")
    for _ in $(seq 150); do
      kill -0 "$pid" 2>/dev/null || break # Caddy exited (port taken, bad config): no point probing
      if [ "$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/__ready" || true)" != 000 ]; then
        kill -0 "$pid" 2>/dev/null && { CPORT="$port"; CAPORT="$aport"; return 0; }
        break
      fi
      sleep 0.2
    done
    if kill -0 "$pid" 2>/dev/null; then # alive but never answered: a real failure, not a port race
      cat "$WORK/caddy-$port.log"; echo "FAIL caddy did not answer on :$port within 30 s"; exit 1
    fi
    grep -q 'address already in use' "$WORK/caddy-$port.log" || { cat "$WORK/caddy-$port.log"; echo "FAIL caddy exited before it was ready"; exit 1; }
    echo "note: port $port was taken before caddy bound it (attempt $attempt), trying another"
  done
  echo "FAIL no free port for caddy after 5 attempts"; exit 1
}

start_caddy selfhost; PORT="$CPORT"; CAPORT_FIRST="$CAPORT"
P="http://127.0.0.1:$PORT"
# get <path> [curl args]: headers (lower-cased names kept as sent) in $H, body in $B, status in $S
get() { local path="$1"; shift; S="$(curl -s --path-as-is -D "$WORK/h" -o "$WORK/b" -w '%{http_code}' "$@" "$P$path")"; H="$(tr -d '\r' < "$WORK/h")"; B="$(tr -d '\000' < "$WORK/b")"; }
hv() { printf '%s\n' "$H" | sed -n "s/^$1:[[:space:]]*//Ip" | tail -n 1; }

# --- pages
get /
expect_eq "/ serves index.html" 200 "$S"
expect_has "  as html" "text/html" "$(hv content-type)"
expect_has "  index.html is the page" "<title>index</title>" "$B"
expect_eq "  html is revalidated, not cached blindly" "no-cache" "$(hv cache-control)"
expect_eq "  nosniff" "nosniff" "$(hv x-content-type-options)"
expect_eq "  HSTS equals the API's (max-age one year, includeSubDomains)" "max-age=31536000; includeSubDomains" "$(hv strict-transport-security)"
expect_eq "  Referrer-Policy" "strict-origin-when-cross-origin" "$(hv referrer-policy)"
expect_has "  Permissions-Policy is minimal (camera, microphone off)" "camera=(), microphone=()" "$(hv permissions-policy)"
expect_has "  header CSP forbids framing" "frame-ancestors 'none'" "$(hv content-security-policy)"
expect_has "  and pins base-uri / form-action" "base-uri 'self'; form-action 'self'" "$(hv content-security-policy)"
expect_eq "  X-Frame-Options DENY" "DENY" "$(hv x-frame-options)"
expect_eq "  carries an ETag" 1 "$(printf '%s\n' "$H" | grep -ci '^etag:')"
expect_eq "  no Server header" 0 "$(printf '%s\n' "$H" | grep -ci '^server:')"
get /index.html
expect_eq "/index.html answers in place (no redirect: it is a Keycloak redirect URI)" 200 "$S"
for page in dashboard profile trip trip-edit recover tokyo; do
  get "/$page.html"
  if [ "$S" = 200 ] && [ "$(hv cache-control)" = no-cache ]; then t_ok "/$page.html: 200, no-cache"; else t_fail "/$page.html: 200, no-cache" "status $S, cache-control '$(hv cache-control)'"; fi
done
get '/trip-edit.html?tripId=12'
expect_eq "a page with a query string is the same static page" 200 "$S"
get /silent-check-sso.html
expect_eq "silent-check-sso.html: 200" 200 "$S"
expect_has "  may be framed by the app itself only" "frame-ancestors 'self'" "$(hv content-security-policy)"
expect_eq "  X-Frame-Options SAMEORIGIN" "SAMEORIGIN" "$(hv x-frame-options)"
expect_not "  no 'none' left over from the default" "frame-ancestors 'none'" "$(hv content-security-policy)"

# --- assets, MIME types, caching, compression
get /assets/index-Ab12Cd34.js -H 'Accept-Encoding: gzip'
expect_eq "hashed js: 200" 200 "$S"
expect_has "  javascript MIME" "javascript" "$(hv content-type)"
expect_eq "  one year, immutable" "public, max-age=31536000, immutable" "$(hv cache-control)"
expect_eq "  gzip when asked" "gzip" "$(hv content-encoding)"
expect_has "  Vary: Accept-Encoding" "Accept-Encoding" "$(hv vary)"
expect_eq "  nosniff on assets too" "nosniff" "$(hv x-content-type-options)"
get /assets/index-Ab12Cd34.js
expect_eq "  not compressed when not asked" "" "$(hv content-encoding)"
get /assets/index-Ef56Gh78.css -H 'Accept-Encoding: zstd, gzip'
expect_has "hashed css: text/css" "text/css" "$(hv content-type)"
expect_eq "  immutable" "public, max-age=31536000, immutable" "$(hv cache-control)"
# a page opened before the deploy asks for its own build's hashed files: served from the kept copy
get /assets/todayFlag-Old11Aa.css
expect_eq "an earlier build's css: 200 from the kept copy" 200 "$S"
expect_has "  text/css (not the plain-text 404 that left the page unstyled)" "text/css" "$(hv content-type)"
expect_eq "  one year, immutable" "public, max-age=31536000, immutable" "$(hv cache-control)"
expect_eq "  nosniff" "nosniff" "$(hv x-content-type-options)"
expect_eq "  HSTS" "max-age=31536000; includeSubDomains" "$(hv strict-transport-security)"
expect_has "  header CSP forbids framing" "frame-ancestors 'none'" "$(hv content-security-policy)"
get /assets/todayFlag-Old11Aa.css -H 'Accept-Encoding: br'
expect_eq "  its br sidecar when accepted" "OLD-BR" "$B"
get /assets/index-Ef56Gh78.css
expect_not "the current build wins over the kept copy" "STALE-COPY" "$B"
get /assets/.env
expect_eq "a dotfile in the kept copy is not public" 404 "$S"
get /assets/nowhere-Xx00.css
expect_eq "a hashed file no build has: 404" 404 "$S"
# pre-compressed sidecars (precompressed br zstd gzip): the one the browser accepts, as is
get /assets/pre-Zz99Yy88.js -H 'Accept-Encoding: br, gzip'
expect_eq "precompressed js: 200" 200 "$S"
expect_eq "  br preferred when accepted" "br" "$(hv content-encoding)"
expect_eq "  the .br sidecar is the body" "BR-SIDECAR" "$B"
expect_has "  the MIME type is the original's (javascript), not the sidecar's" "javascript" "$(hv content-type)"
expect_has "  Vary: Accept-Encoding" "Accept-Encoding" "$(hv vary)"
expect_eq "  still one year, immutable" "public, max-age=31536000, immutable" "$(hv cache-control)"
get /assets/pre-Zz99Yy88.js -H 'Accept-Encoding: zstd'
expect_eq "  zstd sidecar for a client that only takes zstd" "zstd" "$(hv content-encoding)"
expect_eq "  the .zst sidecar is the body" "ZST-SIDECAR" "$B"
get /assets/pre-Zz99Yy88.js -H 'Accept-Encoding: gzip'
expect_eq "  gzip sidecar for a client that only takes gzip" "gzip" "$(hv content-encoding)"
expect_eq "  the .gz sidecar is the body" "GZ-SIDECAR" "$B"
get /assets/pre-Zz99Yy88.js
expect_eq "  no Accept-Encoding: the original, uncompressed" "" "$(hv content-encoding)"
expect_has "  the original body" "export const y" "$B"
get /sw.js
expect_has "sw.js: javascript MIME" "javascript" "$(hv content-type)"
expect_eq "  revalidated on every load (a redeploy must reach the service worker)" "no-cache" "$(hv cache-control)"
get /manifest.json
expect_has "manifest.json: json MIME" "json" "$(hv content-type)"
expect_eq "  revalidated" "no-cache" "$(hv cache-control)"
get /icons/icon-192.png
expect_eq "icons: image/png" "image/png" "$(hv content-type)"
expect_eq "  cached for a day (not hashed, so not immutable)" "public, max-age=86400" "$(hv cache-control)"
get /landing-photo-640.webp
expect_eq "hero webp: image/webp" "image/webp" "$(hv content-type)"
expect_eq "  cached for a day" "public, max-age=86400" "$(hv cache-control)"
get /landing-photo-640.avif
expect_eq "hero avif: image/avif" "image/avif" "$(hv content-type)"
get /assets/index-Ab12Cd34.js
etag="$(hv etag)"
get /assets/index-Ab12Cd34.js -H "If-None-Match: $etag"
expect_eq "conditional GET with the ETag: 304" 304 "$S"
get / -I
expect_eq "HEAD / works" 200 "$S"

# --- no SPA fallback, nothing else exposed
get /nope
expect_eq "unknown path: 404 (no SPA fallback)" 404 "$S"
expect_eq "  plain text body when the build has no 404.html" "Not found" "$B"
get /dashboard
expect_eq "a page name without .html is 404, not index.html" 404 "$S"
get /nope.html
expect_eq "unknown .html: 404" 404 "$S"
get /assets/
expect_eq "no directory listing for /assets/" 404 "$S"
get /icons/
expect_eq "no directory listing for /icons/" 404 "$S"
get /.env
expect_eq "dotfiles are not served" 404 "$S"
get /../../etc/passwd
case "$S" in 400|404) t_ok "path traversal refused ($S)" ;; *) t_fail "path traversal refused" "status $S" ;; esac
get /%2e%2e/%2e%2e/etc/passwd
case "$S" in 400|404) t_ok "encoded path traversal refused ($S)" ;; *) t_fail "encoded path traversal refused" "status $S" ;; esac
get / -X POST
case "$S" in 200|404|405) t_ok "POST / does not crash the server ($S)" ;; *) t_fail "POST /" "status $S" ;; esac

# --- the site's own 404 page, when the build has one
printf '<!doctype html><title>Page not found</title>\n' > "$DIST/404.html"
get /nope
expect_eq "with a 404.html in the build: unknown path is still 404" 404 "$S"
expect_has "  and shows the site's page" "Page not found" "$B"
expect_has "  as html" "text/html" "$(hv content-type)"
expect_eq "  nosniff" "nosniff" "$(hv x-content-type-options)"
get /api/missing
expect_eq "an upstream 404 reaches the client untouched (status)" 404 "$S"
expect_has "  and its own body (not the 404 page)" '"upstream": "backend"' "$B"
rm -f "$DIST/404.html"

# --- /api and /auth are routed exactly as before and never answered by the frontend
get /api/health
expect_eq "/api/health reaches the backend" 200 "$S"
expect_eq "  upstream is the backend" "backend" "$(hv x-upstream)"
expect_has "  it sees the original path" '"path": "/api/health"' "$B"
expect_has "  and X-Forwarded-Proto https" '"xfp": "https"' "$B"
expect_not "  no frontend CSP header on API responses" "frame-ancestors" "$H"
expect_not "  no frontend cache policy on API responses" "no-cache" "$H"
get /api
expect_eq "/api (no slash) reaches the backend" "backend" "$(hv x-upstream)"
get /auth/realms/japan-trip/.well-known/openid-configuration
expect_eq "/auth reaches Keycloak" "keycloak" "$(hv x-upstream)"
expect_has "  Keycloak sees https and the public host" '"xfp": "https"' "$B"
expect_has "  and X-Forwarded-Host" '"xfh": "box.example.ts.net"' "$B"
expect_not "  no frontend headers on Keycloak responses" "frame-ancestors" "$H"
get /auth/realms/japan-trip/protocol/openid-connect/auth -H 'X-Forwarded-For: 198.51.100.7'
expect_has "  Keycloak gets only the client IP Caddy resolved (private peer: X-Forwarded-For is trusted)" '"xff": "198.51.100.7"' "$B"
get /auth/realms/japan-trip/protocol/openid-connect/auth -H 'X-Forwarded-For: 203.0.113.9, 198.51.100.7'
expect_has "  and not the client-chosen leftmost entry" '"xff": "198.51.100.7"' "$B"
for path in /auth/admin /auth/admin/ /auth/admin/master/console/ /auth/realms/master /auth/realms/master/protocol/openid-connect/token; do
  get "$path"
  if [ "$S" = 404 ] && [ -z "$(hv x-upstream)" ]; then t_ok "$path: 404 from the proxy, never proxied"; else t_fail "$path: 404 from the proxy" "status $S, upstream '$(hv x-upstream)'"; fi
done
: > "$WORK/gate.log"
get /auth/realms/japan-trip/login-actions/registration -X POST
expect_eq "sign-up POST: asked the backend's gate first" "gate 127.0.0.1" "$(head -n 1 "$WORK/gate.log")"
expect_eq "  then reached Keycloak" "keycloak" "$(hv x-upstream)"
get /internal/signup-gate
expect_eq "/internal/signup-gate is not published (404 from the frontend handle, not the gate)" 404 "$S"
expect_eq "  and nothing was asked of the gate" 1 "$(wc -l < "$WORK/gate.log" | tr -d ' ')"

# --- OWNER-ADMIN-02 + A3 with FRONTEND_MODE=selfhost: the public site answers 404 for /auth/admin* and
# /auth/realms/master* WHATEVER the request carries (no header exception any more); only the tailnet-only
# admin listener (:8081 in production, behind `tailscale serve --https=9443`) runs the real generated
# gate. No route forwards a Tailscale-* header (a client-sent one is dropped on /api, /auth and the gate).
start_caddy selfhost owner@example.com; PORT4="$CPORT"; APORT4="$CAPORT"
P="http://127.0.0.1:$PORT4"
TS='Tailscale-User-Login: owner@example.com'
# Updated for A3: this block used to expect "the owner login reaches Keycloak" on the public site.
ADMIN_PROBES=(/auth/admin /auth/admin/ /auth/admin/master/console/ /auth/admin/realms/japan-trip/users
  /auth/realms/master /auth/realms/master/protocol/openid-connect/token
  /auth/realms/master/protocol/openid-connect/3p-cookies/step1.html
  # Spellings a router might normalise to the same resource: case, percent-encoding, dot and double
  # slashes, and JAX-RS matrix parameters (";x"), which Keycloak drops before routing.
  /auth/ADMIN/ /auth/%61dmin/ //auth/admin/ /auth//admin/ /auth/./admin/ /auth/x/../admin/ /auth/realms/MASTER
  /auth/realms/%6daster /auth/realms//master /auth/admin%2Fmaster '/auth/admin;x/' '/auth/admin;x/master/console/'
  '/auth/realms;x/master/protocol/openid-connect/token' '/auth/realms/master;x' '/auth;x/admin/' /auth/admin%3Bx/)
# Every header a proxy, Tailscale or an attacker could use to look "internal" or "tailnet".
FORGED=("$TS" 'Tailscale-User-Name: Owner' 'Tailscale-User-Login: intruder@example.com'
  'X-Forwarded-Host: box.example.ts.net:9443' 'X-Forwarded-Port: 9443' 'X-Forwarded-Proto: https'
  'X-Forwarded-For: 127.0.0.1' 'X-Real-IP: 127.0.0.1' 'Forwarded: for=127.0.0.1;host=box.example.ts.net:9443'
  'X-Original-URL: /auth/admin/' 'X-Rewrite-URL: /auth/admin/' 'Host: box.example.ts.net:9443')
for path in "${ADMIN_PROBES[@]}"; do
  bad=""
  get "$path"
  { [ "$S" = 404 ] && [ -z "$(hv x-upstream)" ]; } || bad="no header -> $S $(hv x-upstream)"
  for h in "${FORGED[@]}"; do
    get "$path" -H "$h"
    { [ "$S" = 404 ] && [ -z "$(hv x-upstream)" ]; } || bad="$bad; '$h' -> $S $(hv x-upstream)"
  done
  get "$path" -H "$TS" -H 'Tailscale-User-Name: Owner' -H 'X-Forwarded-Host: box.example.ts.net:9443' -H 'X-Forwarded-Port: 9443'
  { [ "$S" = 404 ] && [ -z "$(hv x-upstream)" ]; } || bad="$bad; all at once -> $S $(hv x-upstream)"
  [ -z "$bad" ] && t_ok "A3 gate on + selfhost, public site: $path is 404 from the proxy with no header and with any forged header" \
    || t_fail "A3 gate on + selfhost, public site: $path is 404 from the proxy with no header and with any forged header" "$bad"
done
get /auth/realms/japan-trip -H "$TS"
expect_eq "  a normal /auth route still reaches Keycloak" "keycloak" "$(hv x-upstream)"
expect_has "  and strips the header" '"tsl": ""' "$B"
get /api/health -H "$TS"
expect_has "  /api strips the header" '"tsl": ""' "$B"
expect_eq "  /api is still the backend" "backend" "$(hv x-upstream)"
get /index.html -H "$TS"
expect_eq "  the static frontend is unaffected by the gate" 200 "$S"
get /dashboard.html -H 'Tailscale-User-Login: intruder@example.com'
expect_eq "  and ignores the header" 200 "$S"
# The tailnet-only admin listener: the real generated gate.
P="http://127.0.0.1:$APORT4"
get /auth/admin/
expect_eq "A3 tailnet admin listener: /auth/admin without the owner header is 404" 404 "$S"
expect_eq "  and never proxied" "" "$(hv x-upstream)"
get /auth/admin/ -H 'Tailscale-User-Login: intruder@example.com'
expect_eq "  another login is 404" 404 "$S"
get /auth/realms/master/protocol/openid-connect/token -H 'Tailscale-User-Login: intruder@example.com'
expect_eq "  master realm for another login is 404" 404 "$S"
get /auth/admin/master/console/ -H "$TS"
expect_eq "  the owner login reaches Keycloak" "keycloak" "$(hv x-upstream)"
expect_has "  which never sees the Tailscale header" '"tsl": ""' "$B"
expect_has "  and sees the public name" '"xfh": "box.example.ts.net"' "$B"
expect_has "  with the tailnet port (KC_HOSTNAME_ADMIN)" '"xfport": "9443"' "$B"
get /auth/realms/master -H "$TS"
expect_eq "  master realm for the owner reaches Keycloak" "keycloak" "$(hv x-upstream)"
get /auth/resources/abc/admin/keycloak.v2/main.js -H "$TS"
expect_eq "  the console resources for the owner reach Keycloak" "keycloak" "$(hv x-upstream)"
get /auth/realms/japan-trip/.well-known/openid-configuration -H "$TS"
expect_eq "  the app realm is not served here (404)" 404 "$S"
expect_eq "    and never proxied" "" "$(hv x-upstream)"
get /api/health -H "$TS"
expect_eq "  /api is not served here (404)" 404 "$S"
expect_eq "    and never proxied" "" "$(hv x-upstream)"
get /index.html -H "$TS"
expect_eq "  the static frontend is not served here (404)" 404 "$S"
start_caddy pages owner@example.com; PORT5="$CPORT"; APORT5="$CAPORT"
P="http://127.0.0.1:$PORT5"
get /auth/admin/
expect_eq "gate on + pages: no header is 404" 404 "$S"
get /auth/admin/ -H "$TS"
expect_eq "  the owner header on the public site is 404 too (A3)" 404 "$S"
expect_eq "    and never proxied" "" "$(hv x-upstream)"
get /index.html -H "$TS"
expect_eq "  mode pages: the proxy still serves no page" 404 "$S"
P="http://127.0.0.1:$APORT5"
get /auth/admin/ -H "$TS"
expect_eq "  the owner login reaches Keycloak on the tailnet admin listener" "keycloak" "$(hv x-upstream)"
P="http://127.0.0.1:$PORT"
# Gate OFF (no generated file): the admin listener is a 404 for everything, the owner included.
P="http://127.0.0.1:$CAPORT_FIRST"
get /auth/admin/ -H "$TS"
expect_eq "gate off: the tailnet admin listener answers 404 to the owner too" 404 "$S"
expect_eq "  and never proxies" "" "$(hv x-upstream)"
P="http://127.0.0.1:$PORT"

# --- an upstream that is down is a 502, never turned into a frontend page
kill "${pids[0]}" 2>/dev/null
# Wait until the backend really refuses connections (it ends when the signal is handled, not after a fixed pause).
for _ in $(seq 100); do kill -0 "${pids[0]}" 2>/dev/null || break; sleep 0.1; done
get /api/health
expect_eq "backend down: /api answers 502 (not a 404 page, not a stale page)" 502 "$S"
get /dashboard.html
expect_eq "backend down: the static frontend keeps working" 200 "$S"

# --- FRONTEND_MODE=pages (the default) and an unset mode serve nothing but /api and /auth
start_caddy pages; PORT2="$CPORT"
P="http://127.0.0.1:$PORT2"
get /
expect_eq "mode pages: / is 404 (GitHub Pages serves the site)" 404 "$S"
expect_eq "  plain body" "Not found" "$B"
get /dashboard.html
expect_eq "mode pages: no page is served from this proxy" 404 "$S"
get /auth/realms/japan-trip
expect_eq "mode pages: /auth is still proxied" "keycloak" "$(hv x-upstream)"
get /auth/admin/
expect_eq "mode pages: the admin console is still blocked" 404 "$S"
start_caddy ""; PORT3="$CPORT"
P="http://127.0.0.1:$PORT3"
get /index.html
expect_eq "no FRONTEND_MODE at all behaves as pages (an old compose file keeps working)" 404 "$S"

printf '\n%d passed, %d failed\n' "$pass" "$failn"
[ "$failn" -eq 0 ]
