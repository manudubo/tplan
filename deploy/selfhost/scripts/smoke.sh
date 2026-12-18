#!/usr/bin/env bash
# End-to-end smoke test of the REAL running site. Read-only and safe on production.
#
#   ./scripts/smoke.sh               # all checks, on the server (uses .env)
#   ./scripts/smoke.sh --public-only # from a laptop: needs only PUBLIC_HOST (and
#                                    # optionally FRONTEND_ORIGIN) in the environment
#
# 1 API ready (local proxy and public URL)   4 protected API paths refuse anonymous
# 2 Keycloak accepts EVERY login redirect      and forged tokens; health stays public
#   page (read from the frontend source),    5 security headers (API and Pages), CORS
#   and refuses unregistered ones            6 optional: real login with SMOKE_USERNAME /
# 3 realm sanity (issuer, language, sign-up,   SMOKE_PASSWORD, API calls, refresh, logout
#   admin/master not public)                 (step 6 is skipped, not failed, when unset)
#                                            with AGENT_TOKEN_EXCHANGE=shadow|on step 6 also exchanges the
#                                            smoke user's token as the planner agent and checks the result
#
# The admin gate (KC_ADMIN_VIA_TAILSCALE, on by default, OWNER-ADMIN-02) changes the admin/master check of step 3: on the
# server it probes the LOCAL proxy (no header = 404, owner header = served); with --public-only
# it needs KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=<login> in the environment and
# must run from OUTSIDE the tailnet: no header = 404 and a forged header = 404.
#
# Creates nothing except short-lived Keycloak login sessions; step 6 signs in as
# the dedicated smoke user (docs/SELF-HOSTING.md "Smoke test"). Never prints
# tokens, passwords or codes, and never puts them on a command line.
# With FRONTEND_MODE=selfhost (the kit serves the frontend) step 2 uses the same-origin pages, step 5
# also checks the home page (CSP, nosniff, frame-ancestors), an immutable hashed bundle, revalidated
# sw.js/manifest, trip-edit.html and 404s, and has no CORS check for its own origin.
# Exit code 0 = every check passed (warnings allowed), 1 = at least one FAIL.
# Connection failures (curl exit != 0 or HTTP 000, e.g. a Funnel/tunnel blip right after a restart) are
# retried up to 2 more times, SMOKE_RETRY_WAIT seconds apart (default 3), at most SMOKE_MAX_RETRIES
# (default 12) retries per run. A real HTTP status (404, 401, 403, 5xx...) is final and never retried.
# A check that passes after retrying shows "(after N retries)" and counts as a warning, not a failure.
# FORGED_HEADER_TEST_DONE=YYYY-MM-DD (optional) records the day you ran the external forged-header test;
# the MANDATORY reminder then becomes an [ OK ] line saying so. An invalid date fails the run.
# Test hooks: SMOKE_PUBLIC_BASE (replaces https://PUBLIC_HOST), SMOKE_TIMEOUT (seconds),
# SMOKE_RETRY_WAIT (tests use 0), SMOKE_KEYCLOAK_TS and SMOKE_MESSAGES_DIR (where the page list and theme texts are read).
set -uo pipefail
# shellcheck source=SCRIPTDIR/lib/common.sh
. "$(dirname "$0")/lib/common.sh"

PUBLIC_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --public-only) PUBLIC_ONLY=1; shift ;;
    -h|--help) sed -n "2,34p" "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument '$1' (see --help)" ;;
  esac
done

# ---- configuration ---------------------------------------------------------
if [ "$PUBLIC_ONLY" = 1 ]; then
  # .env is optional here (a laptop has none); the environment wins over it.
  [ ! -f "$ENV_FILE" ] || load_env_file "$ENV_FILE"
  PUBLIC_HOST="${PUBLIC_HOST:-}"; PUBLIC_HOST="${PUBLIC_HOST%.}"
  if [ -z "${SMOKE_PUBLIC_BASE:-}" ]; then
    [ -n "$PUBLIC_HOST" ] || die "--public-only needs PUBLIC_HOST (e.g. PUBLIC_HOST=legion-server.tailad4a36.ts.net $0 --public-only)."
    is_fqdn "$PUBLIC_HOST" || die "PUBLIC_HOST '$PUBLIC_HOST' is not a host name (no https://, no path, no port)."
  fi
  KEYCLOAK_REALM="${KEYCLOAK_REALM:-japan-trip}"
  FRONTEND_ORIGIN="${FRONTEND_ORIGIN:-$(deploy_default pagesOrigin)}" || exit 1
  FRONTEND_BASE_PATH="${FRONTEND_BASE_PATH:-$(deploy_default appBasePath)}" || exit 1
  FRONTEND_BASE_PATH="${FRONTEND_BASE_PATH%/}"
  API_HOST="$PUBLIC_HOST"; INGRESS=""
  # FRONTEND_MODE / FRONTEND_PAGES_ALSO / FRONTEND_ORIGIN_EXTRA from the environment or .env, same rules as the kit.
  PUBLIC_HOST="${PUBLIC_HOST:-${SMOKE_PUBLIC_BASE:-}}"; PUBLIC_HOST="${PUBLIC_HOST#*://}"
  derive_frontend
else
  load_config
fi
case "$FRONTEND_ORIGIN" in http://*|https://*) ;; *) die "FRONTEND_ORIGIN '$FRONTEND_ORIGIN' must start with https://" ;; esac
PUBLIC_BASE="${SMOKE_PUBLIC_BASE:-https://$PUBLIC_HOST}"; PUBLIC_BASE="${PUBLIC_BASE%/}"
# Hosted by the kit (FRONTEND_MODE=selfhost): the frontend IS the public base, same origin as /api and /auth.
# (SMOKE_PUBLIC_BASE replaces https://PUBLIC_HOST everywhere, so it replaces the derived origin too.)
SELFHOST_FE=0
if [ "${FRONTEND_MODE:-pages}" = selfhost ]; then SELFHOST_FE=1; FRONTEND_ORIGIN="$PUBLIC_BASE"; fi
API="$PUBLIC_BASE/api"
KC="$PUBLIC_BASE/auth"
REALM_URL="$KC/realms/$KEYCLOAK_REALM"
OIDC="$REALM_URL/protocol/openid-connect"
PAGES_BASE="$FRONTEND_ORIGIN$FRONTEND_BASE_PATH"
CLIENT_ID=japan-trip-frontend
KEYCLOAK_TS="${SMOKE_KEYCLOAK_TS:-$REPO_DIR/frontend/src/auth/keycloak.ts}"
MESSAGES_DIR="${SMOKE_MESSAGES_DIR:-$REPO_DIR/keycloak/themes/japan-trip/login/messages}"
TIMEOUT="${SMOKE_TIMEOUT:-15}"
CHALLENGE=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM  # S256 of a throw-away verifier (steps 2-3 never exchange the code)

command -v curl >/dev/null || die "curl is not installed."
command -v python3 >/dev/null || die "python3 is not installed."
T="$(mktemp -d)"; chmod 700 "$T"
trap 'rm -rf "$T"' EXIT

passed=0; warned=0; FAILS=()
R_CODE=""; R_ATTEMPTS=0
RETRY_WAIT="${SMOKE_RETRY_WAIT:-3}"; MAX_RETRIES="${SMOKE_MAX_RETRIES:-12}"
TOTAL_RETRIES=0   # retries spent in this run (the cap)
CHECK_RETRIES=0   # retries spent since the last good/bad (what the next result reports)
good() {
  if [ "$CHECK_RETRIES" -gt 0 ]; then
    ok "$* (after $CHECK_RETRIES retries)"; warned=$((warned + 1))   # informational: the link was flaky
  else ok "$*"; fi
  CHECK_RETRIES=0; passed=$((passed + 1))
}
# bad "what failed" "how to fix it": the hint is repeated in the final summary.
bad()  {
  local msg="$1"
  [ "$R_CODE" != 000 ] || [ "${R_ATTEMPTS:-1}" -le 1 ] || msg="$msg; connection failed after $R_ATTEMPTS attempts"
  fail "$msg"; FAILS+=("$msg"$'\t'"${2:-see docs/SELF-HOSTING.md 'Troubleshooting'}"); CHECK_RETRIES=0
}
note() { warn "$*"; warned=$((warned + 1)); }
# YYYY-MM-DD and a real calendar day (bash 3.2: no date -d, which differs between GNU and BSD).
valid_iso_date() {
  case "$1" in [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;; *) return 1 ;; esac
  local y=$((10#${1%%-*})) m d dim
  m=${1#*-}; m=$((10#${m%%-*})); d=$((10#${1##*-}))
  [ "$y" -ge 2000 ] && [ "$m" -ge 1 ] && [ "$m" -le 12 ] && [ "$d" -ge 1 ] || return 1
  case "$m" in 4|6|9|11) dim=30 ;; 2) dim=28; if [ $((y % 4)) -eq 0 ] && { [ $((y % 100)) -ne 0 ] || [ $((y % 400)) -eq 0 ]; }; then dim=29; fi ;; *) dim=31 ;; esac
  [ "$d" -le "$dim" ]
}

# ---- helpers ---------------------------------------------------------------
cat > "$T/h.py" <<'PY'
import hashlib, html, json, os, re, secrets, sys, base64
from html.parser import HTMLParser
from urllib.parse import urlparse, parse_qs

def b64(b): return base64.urlsafe_b64encode(b).rstrip(b"=").decode()
def read(p):
    with open(p, encoding="utf-8", errors="replace") as f: return f.read()

cmd, args = sys.argv[1], sys.argv[2:]
if cmd == "pages":      # LOGIN_REDIRECT_PAGES of frontend/src/auth/keycloak.ts
    m = re.search(r"LOGIN_REDIRECT_PAGES\s*=\s*\[([^\]]*)\]", read(args[0]))
    print("\n".join(re.findall(r"['\"]([^'\"]+)['\"]", m.group(1))) if m else "")
elif cmd == "prop":     # one value of a Java .properties file
    for line in read(args[0]).splitlines():
        if line.startswith(args[1] + "="):
            v = line.split("=", 1)[1].strip()
            print(re.sub(r"\\u([0-9a-fA-F]{4})", lambda x: chr(int(x.group(1), 16)), v)); break
elif cmd == "json":     # one top-level string field
    try: v = json.loads(read(args[0])).get(args[1], "")
    except ValueError: v = ""
    print(v if isinstance(v, str) else "")
elif cmd == "form":     # action, has username, has password of the first <form>
    t = read(args[0]); m = re.search(r"<form[^>]*\saction=\"([^\"]+)\"", t)
    print("%s\t%d\t%d" % (html.unescape(m.group(1)) if m else "",
          int('name="username"' in t), int('name="password"' in t)))
elif cmd == "qparam":
    print((parse_qs(urlparse(args[0]).query).get(args[1]) or [""])[0])
elif cmd == "langhas":  # does the page carry the message (as is or HTML-escaped)?
    body, v = read(args[0]), args[1]
    sys.exit(0 if v and (v in body or html.escape(v) in body or html.escape(v).replace("&#x27;", "&#39;") in body) else 1)
elif cmd == "forge":    # a well-formed RS256 JWT with a garbage signature
    h = b64(b'{"alg":"RS256","typ":"JWT","kid":"smoke"}')
    p = b64(json.dumps({"sub": "smoke-forged", "iss": args[0], "exp": 4102444800}).encode())
    print("%s.%s.%s" % (h, p, b64(b"not-a-signature" * 20)))
elif cmd == "delegated":  # <subject body> <answer body> <issuer> <client> <audience> <scopes asked> <max ttl>: the
    # agent's exchanged token checked the way backend/src/auth/token-exchange.ts does. Prints ok/fail, never a token.
    def at(path):
        try: v = json.loads(read(path)).get("access_token", "")
        except ValueError: v = ""
        return v if isinstance(v, str) else ""
    def claims(tok):
        p = tok.split(".")
        if len(p) != 3: return None
        try: c = json.loads(base64.urlsafe_b64decode(p[1] + "=" * (-len(p[1]) % 4)))
        except Exception: return None
        return c if isinstance(c, dict) else None
    subj, got = claims(at(args[0])), claims(at(args[1]))
    iss, client, aud, want, maxttl = args[2], args[3], args[4], args[5].split(), int(args[6])
    def verdict():
        if got is None: return "fail\tthe answer carries no JWT access token"
        if got.get("iss") != iss: return "fail\tiss is not %s" % iss
        if subj is None or got.get("sub") != subj.get("sub"): return "fail\tsub is not the smoke user's"
        if got.get("azp") != client: return "fail\tazp is not %s" % client
        a = got.get("aud"); a = a if isinstance(a, list) else [a]
        if aud not in a: return "fail\taud does not name %s" % aud
        exp, iat = got.get("exp"), got.get("iat")
        if not isinstance(exp, (int, float)) or not isinstance(iat, (int, float)): return "fail\tno exp/iat"
        ttl = int(exp - iat)
        if ttl > maxttl: return "fail\tit lives %ds, the backend accepts at most %ds" % (ttl, maxttl)
        sc = [x for x in str(got.get("scope", "")).split() if x.startswith("tplan:")]
        extra = [x for x in sc if x not in want]
        if extra: return "fail\tit carries %s, which was not asked for" % " ".join(extra)
        if want[0] not in sc: return "fail\tit lacks %s" % want[0]
        return "ok\t%d\t%s" % (ttl, " ".join(sc))
    print(verdict())
elif cmd == "pkce":     # verifier, challenge, state
    v = b64(secrets.token_bytes(32))
    print(v, b64(hashlib.sha256(v.encode()).digest()), secrets.token_hex(8))
elif cmd == "csp":      # <html file> <headers file> -> ok | missing | no-script-src | unsafe-inline
    policies = []
    class P(HTMLParser):
        def handle_starttag(self, tag, attrs):
            a = dict(attrs)
            if tag == "meta" and (a.get("http-equiv") or "").lower() == "content-security-policy":
                policies.append(a.get("content") or "")
    P().feed(read(args[0]))
    for line in read(args[1]).splitlines():
        if line.lower().startswith("content-security-policy:"): policies.append(line.split(":", 1)[1])
    verdict = "ok" if policies else "missing"
    restricts = False
    # Browsers enforce every policy they get (the page's <meta> and, with FRONTEND_MODE=selfhost, the
    # proxy's header), so one that says nothing about scripts (frame-ancestors only) loosens nothing:
    # what counts is that some policy restricts scripts and none of them allows 'unsafe-inline'.
    for pol in policies:
        d = {}
        for part in pol.split(";"):
            bits = part.split()
            if bits: d.setdefault(bits[0].lower(), bits[1:])
        eff = d.get("script-src", d.get("default-src"))
        if eff is None: continue
        if "'unsafe-inline'" in eff: verdict = "unsafe-inline"; break
        restricts = True
    if verdict == "ok" and not restricts: verdict = "no-script-src"
    print(verdict)
PY
h() { python3 -I "$T/h.py" "$@"; }

# fetch URL [curl options]: R_CODE (000 = no answer), body in $T/b, headers in $T/h.out.
# fetch_cfg [curl options] < config: like fetch, but url/credentials come from a curl
# config on stdin, so no secret is ever on a command line.
_curl() {
  # A curl config on stdin (fetch_cfg) is read once and replayed on a retry; it never reaches a command line.
  local cfg="" use_cfg=0 rc
  if [ "${1:-}" = --config ]; then use_cfg=1; cfg="$(cat)"; fi
  R_ATTEMPTS=0
  while :; do
    R_ATTEMPTS=$((R_ATTEMPTS + 1))
    : > "$T/b"; : > "$T/h.out"
    if [ "$use_cfg" = 1 ]; then
      R_CODE="$(printf '%s\n' "$cfg" | curl -s --max-time "$TIMEOUT" --connect-timeout 8 -o "$T/b" -D "$T/h.out" -w '%{http_code}' "$@" 2>/dev/null)"; rc=$?
    else
      R_CODE="$(curl -s --max-time "$TIMEOUT" --connect-timeout 8 -o "$T/b" -D "$T/h.out" -w '%{http_code}' "$@" 2>/dev/null </dev/null)"; rc=$?
    fi
    [ -n "$R_CODE" ] || R_CODE=000
    # Only a failed connection is retried; any HTTP status is a definitive answer.
    { [ "$rc" -ne 0 ] || [ "$R_CODE" = 000 ]; } || break
    [ "$R_CODE" = 000 ] || R_CODE=000
    [ "$R_ATTEMPTS" -lt 3 ] && [ "$TOTAL_RETRIES" -lt "$MAX_RETRIES" ] || break
    TOTAL_RETRIES=$((TOTAL_RETRIES + 1)); CHECK_RETRIES=$((CHECK_RETRIES + 1))
    sleep "$RETRY_WAIT"
  done
}
fetch() { _curl "$@"; }
fetch_cfg() { _curl --config - "$@"; }
hdr() { sed -n "s/^$1:[[:space:]]*//Ip" "$T/h.out" | tr -d '\r' | tail -n 1; }
body_has() { grep -qE "$1" "$T/b"; }
cfg_q() { local v="$1"; v="${v//\\/\\\\}"; printf '%s' "${v//\"/\\\"}"; }

# authorize endpoint arguments for a redirect_uri (and extra params)
authorize() { # redirect_uri [extra curl args]; Keycloak-style authorize request
  local ru="$1"; shift
  fetch "$OIDC/auth" -G --data-urlencode "client_id=$CLIENT_ID" --data-urlencode 'response_type=code' \
    --data-urlencode 'scope=openid' --data-urlencode "redirect_uri=$ru" --data-urlencode "code_challenge=${CHALLENGE_OVERRIDE:-$CHALLENGE}" \
    --data-urlencode 'code_challenge_method=S256' --data-urlencode "state=${STATE_OVERRIDE:-x}" --data-urlencode 'nonce=y' "$@"
}
has_login_form() { body_has 'id="kc-form-login"|name="username"'; }

# ---- pages from the repository ---------------------------------------------
# Plain read loop: the array builtin of bash 4+ is not available on macOS (bash 3.2).
PAGES=()
while IFS= read -r _page || [ -n "$_page" ]; do PAGES+=("$_page"); done < <(h pages "$KEYCLOAK_TS" 2>/dev/null)
if [ "${#PAGES[@]}" -eq 0 ]; then
  bad "cannot read LOGIN_REDIRECT_PAGES from $KEYCLOAK_TS" "restore the checkout (git status); the list is the source of truth for the redirect pages"
  PAGES=(dashboard.html)
fi

say "Smoke test: $PUBLIC_BASE  (frontend $PAGES_BASE/)"
[ "$PUBLIC_ONLY" = 1 ] && say "  mode: --public-only (public endpoints only)"

# ---- 1. API ----------------------------------------------------------------
step "1. API readiness"
if [ "$PUBLIC_ONLY" = 0 ] && [ "${INGRESS:-}" != caddy ]; then
  fetch "$(local_proxy_url)/api/health/ready" -H "Host: $API_HOST" -H 'X-Forwarded-Proto: https'
  if [ "$R_CODE" = 200 ] && body_has 'ready'; then good "local proxy $(local_proxy_url)/api/health/ready: 200 ready"
  else bad "local proxy /api/health/ready: $R_CODE (expected 200 ready)" "./scripts/status.sh; ./scripts/compose.sh logs --tail=50 proxy backend (503 = database down or not migrated: ./scripts/deploy.sh)"; fi
fi
fetch "$API/health/ready"
if [ "$R_CODE" = 200 ] && body_has 'ready'; then good "public $API/health/ready: 200 ready"
else bad "public $API/health/ready: $R_CODE (expected 200 ready)" "if the local proxy is fine: ./scripts/funnel.sh enable and check 'tailscale funnel status'; else ./scripts/status.sh"; fi

# ---- 2. Keycloak redirect pages ----------------------------------------------
step "2. Keycloak login redirect pages"
okpages=()
for page in ${PAGES[@]+"${PAGES[@]}"}; do
  ru="$PAGES_BASE/$page"
  authorize "$ru"
  if [ "$R_CODE" = 200 ] && has_login_form; then okpages+=("$page")
  elif [ "$R_CODE" = 400 ] || body_has 'Invalid parameter'; then
    bad "login from $page would fail: Keycloak says 'Invalid parameter: redirect_uri' ($ru not registered)" "./scripts/keycloak-apply.sh (the realm client japan-trip-frontend does not list $page yet; check FRONTEND_ORIGIN/FRONTEND_BASE_PATH too)"
  else
    bad "login page for $page: HTTP $R_CODE without the login form" "./scripts/status.sh; ./scripts/compose.sh logs --tail=50 keycloak"
  fi
done
[ "${#okpages[@]}" -eq 0 ] || good "login page served for ${#okpages[@]} of ${#PAGES[@]} redirect pages: ${okpages[*]}"
for probe in "https://evil.example/tplan/dashboard.html" "$PAGES_BASE/__smoke_not_registered__.html"; do
  authorize "$probe"
  if [ "$R_CODE" = 400 ] || { [ "$R_CODE" != 000 ] && [ "$R_CODE" != 200 ] && [ "${R_CODE:0:1}" != 3 ] && body_has 'Invalid parameter'; }; then
    good "unregistered redirect_uri refused: ${probe#*://}"
  elif [ "$R_CODE" = 000 ]; then
    bad "unregistered redirect_uri probe: no answer from Keycloak" "./scripts/status.sh"
  else
    bad "Keycloak ACCEPTS an unregistered redirect_uri ($probe -> HTTP $R_CODE): a wildcard or too broad redirect is configured" "./scripts/keycloak-apply.sh; never put '*' in valid_redirect_uris"
  fi
done

# HOST-FE-01: every extra frontend (the old Pages site while FRONTEND_PAGES_ALSO=true, FRONTEND_ORIGIN_EXTRA)
# must be accepted too, with its own base path, or switching back (or the other way) would break login.
for url in ${FRONTEND_EXTRA_URLS:-}; do
  authorize "$url${PAGES[0]}"
  if [ "$R_CODE" = 200 ] && has_login_form; then good "login also accepted from the extra frontend ${url}${PAGES[0]}"
  else bad "login from the extra frontend ${url}${PAGES[0]} would fail (HTTP $R_CODE): not registered in Keycloak" "./scripts/keycloak-apply.sh (FRONTEND_ORIGIN_EXTRA and the old Pages site go to extra_app_urls); or drop it: FRONTEND_PAGES_ALSO=false"; fi
done

# ---- 3. Realm sanity (public endpoints only) --------------------------------------
step "3. Realm sanity"
fetch "$REALM_URL/.well-known/openid-configuration"
issuer="$(h json "$T/b" issuer)"
tokep="$(h json "$T/b" token_endpoint)"
if [ "$issuer" = "$REALM_URL" ] && [ "${tokep#"$REALM_URL"/}" != "$tokep" ]; then good "issuer: $issuer"
else bad "issuer is '${issuer:-unreachable (HTTP $R_CODE)}', expected $REALM_URL" "PUBLIC_HOST in .env must be the public name; ./scripts/deploy.sh (Keycloak hostname) then ./scripts/keycloak-apply.sh"; fi

en_title="$(h prop "$MESSAGES_DIR/messages_en.properties" jpSignInTitle)"
es_title="$(h prop "$MESSAGES_DIR/messages_es.properties" jpSignInTitle)"
if [ -z "$en_title" ] || [ -z "$es_title" ]; then
  bad "cannot read jpSignInTitle from $MESSAGES_DIR" "restore the checkout (git status)"
else
  authorize "$PAGES_BASE/${PAGES[0]}" -H 'Accept-Language: es'
  if [ "$R_CODE" = 200 ] && h langhas "$T/b" "$es_title"; then es_ok=1; else es_ok=0; fi
  authorize "$PAGES_BASE/${PAGES[0]}"
  if [ "$R_CODE" = 200 ] && h langhas "$T/b" "$en_title" && ! h langhas "$T/b" "$es_title"; then en_ok=1; else en_ok=0; fi
  if [ "$es_ok" = 1 ] && [ "$en_ok" = 1 ]; then good "language: Accept-Language es -> '$es_title', no header -> '$en_title'"
  else bad "language: es page $([ "$es_ok" = 1 ] && echo Spanish || echo 'NOT Spanish'), default page $([ "$en_ok" = 1 ] && echo English || echo 'NOT English')" "./scripts/keycloak-apply.sh (realm internationalization) and rebuild Keycloak with the theme: ./scripts/deploy.sh"; fi
fi

# Sign-up: the endpoint redirects to the form when open; Keycloak answers an error page when closed.
fetch "$OIDC/registrations" -L -c "$T/reg.jar" -b "$T/reg.jar" -G --data-urlencode "client_id=$CLIENT_ID" --data-urlencode 'response_type=code' \
  --data-urlencode 'scope=openid' --data-urlencode "redirect_uri=$PAGES_BASE/${PAGES[0]}" --data-urlencode "code_challenge=$CHALLENGE" --data-urlencode 'code_challenge_method=S256' \
  --data-urlencode 'state=x' --data-urlencode 'nonce=y' # like every real client: the KC-POL-01 policy refuses a request without state and nonce, which would read as "closed"
if [ "$R_CODE" = 200 ] && body_has 'name="email"'; then reg=open; elif [ "$R_CODE" = 000 ]; then reg=unknown; else reg=closed; fi
want="${REGISTRATION_ENABLED:-}"
case "$reg:$want" in
  unknown:*) bad "registration endpoint: no answer from Keycloak" "./scripts/status.sh" ;;
  open:true|closed:false) good "sign-up is $reg (REGISTRATION_ENABLED=$want)" ;;
  open:false|open:'') [ -z "$want" ] && good "sign-up is open (REGISTRATION_ENABLED not known here, nothing to compare)" \
      || bad "sign-up is OPEN but REGISTRATION_ENABLED=false" "./scripts/keycloak-apply.sh (a console change or an old apply left it open)" ;;
  closed:true) bad "sign-up is CLOSED but REGISTRATION_ENABLED=true" "./scripts/keycloak-apply.sh" ;;
  closed:'') good "sign-up is closed (REGISTRATION_ENABLED not known here, nothing to compare)" ;;
  *) bad "REGISTRATION_ENABLED='$want' must be true or false" "fix .env" ;;
esac

# Admin console and master realm (OWNER-ADMIN-02, A3). The public URL answers 403/404 for them in
# EVERY gate state, with or without a Tailscale-User-Login header (the forged-header probe runs on
# every smoke test). Gate state (resolve_kc_admin_gate; ON by default): on = served only on the
# tailnet-only admin listener (admin_proxy_url, behind `tailscale serve --https=9443`) to the
# owner's Tailscale-User-Login; off / no-login / unsupported: 404 there too.
ADMIN_PATHS=("/auth/admin/" "/auth/admin/master/console/" "/auth/realms/master")
owner_login="${KC_ADMIN_TAILSCALE_LOGIN:-}"; owner_login="${owner_login%%,*}"
if [ "$PUBLIC_ONLY" = 1 ]; then resolve_kc_admin_gate "${HOST_MODE:-}" ""; fi   # full mode: load_config did it
admin_via=false
case "$KC_ADMIN_GATE_STATE" in
  on) admin_via=true ;;
  bad-value|bad-login) bad "$KC_ADMIN_GATE_MSG" "fix .env (or the environment for --public-only)" ;;
  no-login|unsupported)
    kc_admin_gate_warnings; warned=$((warned + 1))
    [ "$PUBLIC_ONLY" = 0 ] || say "  (to test header spoofing from outside, pass KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=<login>)" ;;
esac
# While the gate is on this reminder is printed on every run: the smoke test cannot know whether it
# runs from outside the tailnet, so it never counts the external check as done.
# FORGED_HEADER_TEST_DONE=<YYYY-MM-DD>: the owner's record that the external test passed on that day. It only
# changes the reminder; this run still proves nothing about the public side unless it ran from outside.
forged_done="${FORGED_HEADER_TEST_DONE:-}"
if [ -n "$forged_done" ] && ! valid_iso_date "$forged_done"; then
  bad "FORGED_HEADER_TEST_DONE='$forged_done' is not a real date (use YYYY-MM-DD)" "fix .env (or the environment), or unset it to get the reminder back"
  forged_done=""
fi
if [ "$admin_via" = true ] && [ -n "$forged_done" ]; then
  ok "forged-header test from OUTSIDE the tailnet: recorded as verified on $forged_done (FORGED_HEADER_TEST_DONE); this run does not prove the public side unless it ran from outside the tailnet"
elif [ "$admin_via" = true ]; then
  note "MANDATORY until you have run it: the forged-header test from OUTSIDE the tailnet (phone on mobile data, Tailscale off): KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=$owner_login PUBLIC_HOST=$PUBLIC_HOST ./scripts/smoke.sh --public-only"
fi
probe_login="${owner_login:-probe@example.invalid}"
if [ "$admin_via" != true ]; then
  blocked=()
  for path in "${ADMIN_PATHS[@]}"; do
    fetch "$PUBLIC_BASE$path"
    case "$R_CODE" in
      403|404) ;;
      *) blocked+=("$path=$R_CODE") ;;
    esac
    fetch "$PUBLIC_BASE$path" -H "Tailscale-User-Login: $probe_login"
    case "$R_CODE" in 403|404) ;; *) blocked+=("$path with FORGED header=$R_CODE") ;; esac
  done
  if [ "${#blocked[@]}" -eq 0 ]; then good "admin console and master realm are not public (403/404), with and without a forged Tailscale-User-Login"
  else bad "reachable on the public URL (expected 403/404): ${blocked[*]}" "the proxy must block them (deploy/selfhost/caddy/snippets.caddy): ./scripts/deploy.sh --no-build, then check the Funnel/tunnel points at the proxy port only"; fi
elif [ "$PUBLIC_ONLY" = 1 ]; then
  # Run this from OUTSIDE the tailnet (phone on mobile data, Tailscale off): from a tailnet device the
  # public name can legitimately arrive with an identity, and the first probe would then be 200.
  leaks=()
  for path in "${ADMIN_PATHS[@]}"; do
    fetch "$PUBLIC_BASE$path";                                          [ "$R_CODE" = 403 ] || [ "$R_CODE" = 404 ] || leaks+=("$path without header=$R_CODE")
    fetch "$PUBLIC_BASE$path" -H "Tailscale-User-Login: $owner_login";  [ "$R_CODE" = 403 ] || [ "$R_CODE" = 404 ] || leaks+=("$path with FORGED header=$R_CODE")
  done
  if [ "${#leaks[@]}" -eq 0 ]; then good "admin console and master realm: 404 on the public URL without the header AND with a forged Tailscale-User-Login (run from outside the tailnet)"
  else bad "admin console reachable from the public URL: ${leaks[*]}" "if you ran this from a tailnet device or the server itself, repeat from OUTSIDE the tailnet (phone on mobile data, Tailscale off). If it still fails the identity header can be forged: set KC_ADMIN_VIA_TAILSCALE=false, ./scripts/deploy.sh and report it"; fi
else
  # Full mode on the server. The public URL and the public proxy must answer 404 even WITH the owner's
  # identity (A3: no header exception there); the console is served only by the tailnet-only admin
  # listener, and there only with the owner's identity.
  say "  KC_ADMIN_VIA_TAILSCALE=true: the public URL and the LOCAL proxy $(local_proxy_url) must refuse the owner's header; the tailnet admin listener $(admin_proxy_url) must require it"
  gate=()
  for path in "${ADMIN_PATHS[@]}"; do
    fetch "$PUBLIC_BASE$path" -H "Tailscale-User-Login: $owner_login"
    case "$R_CODE" in 403|404) ;; *) gate+=("public URL $path with the owner header=$R_CODE (expected 404)") ;; esac
    fetch "$(local_proxy_url)$path" -H "Host: $API_HOST" -H 'X-Forwarded-Proto: https' -H "Tailscale-User-Login: $owner_login"
    case "$R_CODE" in 403|404) ;; *) gate+=("local proxy $path with the owner header=$R_CODE (expected 404)") ;; esac
    fetch "$(admin_proxy_url)$path" -H "Host: $PUBLIC_HOST:${KC_ADMIN_TAILNET_PORT:-9443}"
    case "$R_CODE" in 403|404) ;; *) gate+=("admin listener $path without header=$R_CODE (expected 404)") ;; esac
    fetch "$(admin_proxy_url)$path" -H "Host: $PUBLIC_HOST:${KC_ADMIN_TAILNET_PORT:-9443}" -H "Tailscale-User-Login: $owner_login"
    case "$R_CODE" in 200|301|302|303) ;; *) gate+=("admin listener $path with the owner header=$R_CODE (expected 200 or a redirect)") ;; esac
  done
  if [ "${#gate[@]}" -eq 0 ]; then good "admin console and master realm: 404 on the public URL and the local proxy even with the owner's Tailscale-User-Login; on the tailnet admin listener 404 without it, served with it"
  else bad "admin gate: ${gate[*]}" "./scripts/deploy.sh --no-build (Caddy reads the generated gate only at start); check KC_ADMIN_TAILSCALE_LOGIN in .env, and that \`tailscale serve --https=${KC_ADMIN_TAILNET_PORT:-9443}\` points at $(admin_proxy_url) (never Funnel)"; fi
  # The console logs in on its realm's FRONTEND URL (authServerUrl), not on KC_HOSTNAME_ADMIN: while the master
  # realm's issuer is the public URL, the console page loads on the tailnet port and its login hits the public
  # 404. The fix is the master realm's Frontend URL (docs/security/ola3-infra-runbook.md). A warning, not a
  # failure: the site and the scripts work either way, only the browser console does not.
  tailnet_admin="https://$PUBLIC_HOST:${KC_ADMIN_TAILNET_PORT:-9443}/auth"
  fetch "$(admin_proxy_url)/auth/realms/master/.well-known/openid-configuration" -H "Host: $PUBLIC_HOST:${KC_ADMIN_TAILNET_PORT:-9443}" -H "Tailscale-User-Login: $owner_login"
  master_iss="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("issuer", ""))' "$T/b" 2>/dev/null || true)"
  if [ "$master_iss" = "$tailnet_admin/realms/master" ]; then
    good "master realm issuer is the tailnet admin URL ($tailnet_admin): the console logs in on the tailnet port"
  else
    note "master realm issuer is '${master_iss:-unreadable, HTTP $R_CODE}', not $tailnet_admin/realms/master: the browser console cannot log in until the master realm's Frontend URL is $tailnet_admin (docs/security/ola3-infra-runbook.md)"
  fi
  say "  the PUBLIC side is not proven by this run (see the MANDATORY reminder above)."
fi

# ---- 4. Protected API ----------------------------------------------------------
step "4. Protected API paths"
forged="$(h forge "$REALM_URL")"
leaky=()
for path in "/trips" "/users/me" "/suggestions?lat=1&lng=1" "/geocode?q=x"; do
  fetch "$API$path";                                      anon="$R_CODE"
  fetch "$API$path" -H "Authorization: Bearer $forged";   bearer="$R_CODE"
  [ "$anon" = 401 ] && [ "$bearer" = 401 ] || leaky+=("$path (no token $anon, forged token $bearer)")
done
if [ "${#leaky[@]}" -eq 0 ]; then good "401 without a token and with a forged token: /trips /users/me /suggestions /geocode"
else bad "expected 401 but got: ${leaky[*]}" "./scripts/deploy.sh --no-build; if it persists the auth middleware is not active: ./scripts/compose.sh logs --tail=50 backend"; fi
fetch "$API/health"; h1="$R_CODE"
fetch "$API/health/ready"; h2="$R_CODE"
if [ "$h1" = 200 ] && [ "$h2" = 200 ]; then good "health endpoints stay public (200)"
else bad "health endpoints without a token: /health $h1, /health/ready $h2 (expected 200)" "./scripts/status.sh"; fi

# ---- 5. Security headers and CORS -----------------------------------------------
step "5. Security headers and CORS"
fetch "$API/health"
missing=()
[ -n "$(hdr strict-transport-security)" ] || missing+=("Strict-Transport-Security")
[ "$(hdr x-content-type-options | tr '[:upper:]' '[:lower:]')" = nosniff ] || missing+=("X-Content-Type-Options: nosniff")
[ -n "$(hdr content-security-policy)" ] || missing+=("Content-Security-Policy")
if [ "${#missing[@]}" -eq 0 ]; then good "API headers: HSTS, nosniff, Content-Security-Policy"
else bad "public API is missing: ${missing[*]}" "./scripts/deploy.sh --no-build; HSTS needs the proxy to send X-Forwarded-Proto: https and TRUSTED_PROXY_HOPS right"; fi

if [ "$SELFHOST_FE" = 1 ]; then
  FE_LABEL=Frontend
  FE_HSTS_FIX="the proxy sets it (deploy/selfhost/caddy/frontend-selfhost.caddy): ./scripts/deploy.sh --no-build and check that FRONTEND_MODE=selfhost reached it (./scripts/compose.sh ps)"
  FE_PAGES_FIX="FRONTEND_MODE=selfhost but the proxy does not serve the build: ./scripts/deploy.sh (rebuilds the proxy image), then ./scripts/status.sh"
else
  FE_LABEL=Pages
  FE_HSTS_FIX="GitHub repo Settings > Pages > enable 'Enforce HTTPS'"
  FE_PAGES_FIX="Pages not deployed or FRONTEND_BASE_PATH wrong: re-run the Pages deploy workflow, or rebuild the frontend (cspPlugin) and re-run it"
fi
csp_bad=(); page_hdr_checked=0
for page in ${PAGES[@]+"${PAGES[@]}"}; do
  fetch "$PAGES_BASE/$page"
  if [ "$R_CODE" != 200 ]; then csp_bad+=("$page: HTTP $R_CODE"); continue; fi
  verdict="$(h csp "$T/b" "$T/h.out")"
  [ "$verdict" = ok ] || csp_bad+=("$page: CSP $verdict")
  if [ "$page_hdr_checked" = 0 ]; then
    page_hdr_checked=1
    if [ -n "$(hdr strict-transport-security)" ]; then good "$FE_LABEL: Strict-Transport-Security present"
    else bad "$FE_LABEL ($PAGES_BASE) sends no Strict-Transport-Security" "$FE_HSTS_FIX"; fi
    if [ "$(hdr x-content-type-options | tr '[:upper:]' '[:lower:]')" = nosniff ]; then good "$FE_LABEL: X-Content-Type-Options nosniff"
    elif [ "$SELFHOST_FE" = 1 ]; then bad "$FE_LABEL ($PAGES_BASE) sends no X-Content-Type-Options: nosniff" "deploy/selfhost/caddy/frontend-selfhost.caddy sets it: ./scripts/deploy.sh --no-build, and check FRONTEND_MODE=selfhost reached the proxy (./scripts/compose.sh ps)"
    else note "Pages sends no X-Content-Type-Options (GitHub Pages controls its headers; not fixable here)"; fi
  fi
done
if [ "${#csp_bad[@]}" -eq 0 ]; then good "$FE_LABEL: CSP without 'unsafe-inline' in script-src on ${#PAGES[@]} pages"
else bad "$FE_LABEL: ${csp_bad[*]}" "$FE_PAGES_FIX"; fi

# FRONTEND_MODE=selfhost: what only the kit's own proxy can get wrong (caching, headers, 404s).
if [ "$SELFHOST_FE" = 1 ]; then
  fe_bad=()
  fetch "$PUBLIC_BASE/"
  # `<title>` may carry attributes (the pages translate it: <title data-i18n="...">).
  if [ "$R_CODE" != 200 ] || ! body_has '<title[ >]'; then fe_bad+=("/ is not the home page (HTTP $R_CODE)"); fi
  [ "$(hdr x-content-type-options | tr '[:upper:]' '[:lower:]')" = nosniff ] || fe_bad+=("/ without nosniff")
  hdr content-security-policy | grep -q "frame-ancestors 'none'" || fe_bad+=("/ without CSP frame-ancestors 'none' (clickjacking)")
  hdr cache-control | grep -qiE 'no-cache|no-store|max-age=0' || fe_bad+=("/ cacheable without revalidation ('$(hdr cache-control)'): a redeploy would not reach users")
  asset="$(sed -n 's/.*\(\(src\|href\)="\)\(\/assets\/[^"]*\)".*/\3/p' "$T/b" | head -n 1)"
  if [ -z "$asset" ]; then
    fe_bad+=("the home page links no /assets/ bundle (is this the Vite build?)")
  else
    fetch "$PUBLIC_BASE$asset"
    if [ "$R_CODE" != 200 ]; then fe_bad+=("$asset: HTTP $R_CODE")
    else
      case "$(hdr cache-control)" in *immutable*max-age=31536000*|*max-age=31536000*immutable*) ;; *) fe_bad+=("$asset: Cache-Control '$(hdr cache-control)' (expected one year, immutable)") ;; esac
    fi
  fi
  for f in sw.js manifest.json; do
    fetch "$PUBLIC_BASE/$f"
    if [ "$R_CODE" != 200 ]; then fe_bad+=("/$f: HTTP $R_CODE")
    elif ! hdr cache-control | grep -qiE 'no-cache|no-store|max-age=0'; then fe_bad+=("/$f cacheable without revalidation ('$(hdr cache-control)'): the service worker would not update")
    fi
  done
  fetch "$PUBLIC_BASE/trip-edit.html"
  if [ "$R_CODE" != 200 ] || ! hdr content-type | grep -qi 'text/html'; then fe_bad+=("/trip-edit.html is not served as html (HTTP $R_CODE)"); fi
  fetch "$PUBLIC_BASE/__smoke_no_such_page__"
  [ "$R_CODE" = 404 ] || fe_bad+=("an unknown path answers HTTP $R_CODE instead of 404 (an SPA fallback would hide broken links)")
  if [ "${#fe_bad[@]}" -eq 0 ]; then good "Frontend (self-hosted): home page, hashed bundle ($asset), sw.js, manifest, trip-edit.html and 404 behave"
  else bad "Frontend (self-hosted): ${fe_bad[*]}" "./scripts/deploy.sh (rebuilds the proxy image with the frontend); rules: deploy/selfhost/caddy/frontend-selfhost.caddy"; fi
fi

ALLOWED_ORIGINS_HINT="${FRONTEND_ALLOWED_ORIGINS:-$FRONTEND_ORIGIN}"
pre() { fetch "$API/trips" -X OPTIONS -H "Origin: $1" -H 'Access-Control-Request-Method: GET' -H 'Access-Control-Request-Headers: authorization,content-type'; hdr access-control-allow-origin; }
if [ "$SELFHOST_FE" = 1 ]; then
  # Same origin as the API: the browser sends no CORS preflight to its own origin, so there is nothing
  # to allow. Only the old Pages site (a different origin) still needs it while it is registered.
  cors_origins=""
  if [ -n "${FRONTEND_PAGES_URL:-}" ]; then [[ "$FRONTEND_PAGES_URL" =~ ^(https://[^/]+) ]] && cors_origins="${BASH_REMATCH[1]}"; fi
  for url in ${FRONTEND_EXTRA_URLS:-}; do
    [[ "$url" =~ ^(https://[^/]+) ]] || continue
    case " $cors_origins " in *" ${BASH_REMATCH[1]} "*) ;; *) cors_origins="${cors_origins:+$cors_origins }${BASH_REMATCH[1]}" ;; esac
  done
  for o in $cors_origins; do
    acao="$(pre "$o")"
    if [ "$acao" = "$o" ]; then good "CORS preflight from the other frontend $o allowed"
    else bad "CORS preflight from the other frontend $o: Access-Control-Allow-Origin '${acao:-absent}' (expected exactly the origin)" "it is registered as an extra frontend, so ALLOWED_ORIGINS must list it: ./scripts/deploy.sh --no-build (or FRONTEND_PAGES_ALSO=false to drop the old Pages site)"; fi
  done
else
  acao="$(pre "$FRONTEND_ORIGIN")"
  if [ "$acao" = "$FRONTEND_ORIGIN" ]; then good "CORS preflight from $FRONTEND_ORIGIN allowed"
  else bad "CORS preflight from $FRONTEND_ORIGIN: Access-Control-Allow-Origin '${acao:-absent}' (expected exactly the origin)" "FRONTEND_ORIGIN in .env must be exactly the Pages origin (no path, no slash); ./scripts/deploy.sh --no-build"; fi
fi
acao="$(pre https://evil.example)"
if [ -z "$acao" ]; then good "CORS preflight from https://evil.example refused"
else bad "CORS preflight from https://evil.example got Access-Control-Allow-Origin '$acao'" "ALLOWED_ORIGINS must list only the registered frontends ($ALLOWED_ORIGINS_HINT): fix .env, ./scripts/deploy.sh --no-build"; fi

# ---- 6. Optional authenticated check -------------------------------------------------
step "6. Sign-in with the smoke user (optional)"
# 6b. Agent token exchange (roadmap ficha 05), only with AGENT_TOKEN_EXCHANGE=shadow|on: trade the smoke user's access
# token the way the backend does (its confidential client, secret only through the config on stdin) and check what
# Keycloak hands back. This is the runbook's hand test (docs/security/agent-token-exchange-runbook.md, step 3).
agent_xchg() { # scope: one exchange of the token in $T/user_tok
  fetch_cfg < <(
    printf 'url = "%s/token"\n' "$OIDC"
    printf 'user = "%s:%s"\n' "$(cfg_q "$AGENT_CLIENT")" "$(cfg_q "$AGENT_TOKEN_EXCHANGE_CLIENT_SECRET")"
    printf 'data-urlencode = "grant_type=urn:ietf:params:oauth:grant-type:token-exchange"\n'
    printf 'data-urlencode = "subject_token=%s"\n' "$(cfg_q "$(h json "$T/user_tok" access_token)")"
    printf 'data-urlencode = "subject_token_type=urn:ietf:params:oauth:token-type:access_token"\n'
    printf 'data-urlencode = "requested_token_type=urn:ietf:params:oauth:token-type:access_token"\n'
    printf 'data-urlencode = "audience=%s"\ndata-urlencode = "scope=%s"\n' "$(cfg_q "$AGENT_AUD")" "$(cfg_q "$1")"
  )
}
agent_exchange_check() {
  local mode="${AGENT_TOKEN_EXCHANGE:-off}" v why ttl scopes
  case "$mode" in shadow|on) ;; *) return 0 ;; esac
  AGENT_CLIENT="${AGENT_TOKEN_EXCHANGE_CLIENT_ID:-tplan-agent-runtime}"
  AGENT_AUD="${AGENT_TOKEN_EXCHANGE_AUDIENCE:-japan-trip-api}"
  local scope="${AGENT_TOKEN_EXCHANGE_SCOPE:-tplan:read}" fix="see docs/security/agent-token-exchange-runbook.md (step 2 and Rollback)"
  if [ -z "${AGENT_TOKEN_EXCHANGE_CLIENT_SECRET:-}" ]; then
    bad "agent token exchange: AGENT_TOKEN_EXCHANGE=$mode but AGENT_TOKEN_EXCHANGE_CLIENT_SECRET is empty" "$fix"; return
  fi
  agent_xchg "$scope"
  if [ "$R_CODE" != 200 ]; then
    bad "agent token exchange refused (HTTP $R_CODE, $(h json "$T/b" error))" "$fix: 401 = wrong secret, 400/403 = Standard Token Exchange off on $AGENT_CLIENT or the user's token lacks its audience (sign in again)"
    return
  fi
  IFS=$'\t' read -r v why scopes < <(h delegated "$T/user_tok" "$T/b" "$REALM_URL" "$AGENT_CLIENT" "$AGENT_AUD" "$scope" 600)
  if [ "$v" = ok ]; then ttl="$why"; good "agent token exchange ($mode): $AGENT_CLIENT got a ${ttl}s token for $AGENT_AUD with $scopes"
  else bad "agent token exchange: the token is wrong: $why" "$fix"; return; fi
  agent_xchg "$scope tplan:write"
  if [ "$R_CODE" != 200 ]; then good "agent token exchange: asking for tplan:write too is refused (HTTP $R_CODE)"; return; fi
  IFS=$'\t' read -r v why scopes < <(h delegated "$T/user_tok" "$T/b" "$REALM_URL" "$AGENT_CLIENT" "$AGENT_AUD" "$scope" 600)
  if [ "$v" = ok ]; then good "agent token exchange: asking for tplan:write too comes back narrowed to $scopes"
  else bad "agent token exchange widens: asking for tplan:write too returned a token where $why" "the backend still refuses it, but the realm policy is loose: add a client policy with downscope before AGENT_TOKEN_EXCHANGE=on ($fix)"; fi
}
smoke_login() {
  local ru="$PAGES_BASE/${PAGES[0]}" verifier challenge state action hu hp loc code AT RT n at2 rt2
  for v in "$SMOKE_USERNAME" "$SMOKE_PASSWORD"; do
    case "$v" in *$'\n'*) bad "SMOKE_USERNAME/SMOKE_PASSWORD must not contain a line break" "fix .env"; return ;; esac
  done
  read -r verifier challenge state < <(h pkce)
  CHALLENGE_OVERRIDE="$challenge" STATE_OVERRIDE="$state" authorize "$ru" -b "$T/jar" -c "$T/jar"
  if [ "$R_CODE" != 200 ] || ! has_login_form; then
    bad "step 6: Keycloak login page not served (HTTP $R_CODE)" "see step 2"; return
  fi
  loc=""
  for _ in 1 2 3 4; do
    IFS=$'\t' read -r action hu hp < <(h form "$T/b")
    [ -n "$action" ] || break
    case "$action" in /*) action="$PUBLIC_BASE$action" ;; esac
    case "$action" in "$PUBLIC_BASE"/*) ;; *) bad "step 6: the login form posts to another host; nothing was sent" "check the Keycloak hostname (PUBLIC_HOST)"; return ;; esac
    [ "$hu$hp" != 00 ] || break
    # The config goes through a pipe (process substitution): no secret on argv or on disk.
    fetch_cfg -b "$T/jar" -c "$T/jar" < <(
      printf 'url = "%s"\n' "$(cfg_q "$action")"
      [ "$hu" != 1 ] || printf 'data-urlencode = "username=%s"\n' "$(cfg_q "$SMOKE_USERNAME")"
      [ "$hp" != 1 ] || printf 'data-urlencode = "password=%s"\n' "$(cfg_q "$SMOKE_PASSWORD")"
    )
    if [ "$R_CODE" = 302 ]; then loc="$(hdr location)"; break; fi
  done
  case "$loc" in
    "$ru"\?*|"$ru"\#*) ;;
    *) bad "step 6: sign-in as the smoke user did not reach the app (stopped at HTTP $R_CODE)" "wrong SMOKE_USERNAME/SMOKE_PASSWORD, or the account has a passkey, an unverified e-mail or a required action: recreate it as in docs/SELF-HOSTING.md 'Smoke test'"; return ;;
  esac
  code="$(h qparam "$loc" code)"
  if [ "$(h qparam "$loc" state)" != "$state" ] || [ -z "$code" ]; then
    bad "step 6: the redirect carries no code or a wrong state" "./scripts/status.sh; ./scripts/compose.sh logs --tail=50 keycloak"; return
  fi
  tok() { # grant args...: token endpoint call; credentials only through the config on stdin
    local g="$1" k v; shift
    fetch_cfg < <(
      printf 'url = "%s/token"\nheader = "Origin: %s"\n' "$OIDC" "$FRONTEND_ORIGIN"
      printf 'data-urlencode = "grant_type=%s"\ndata-urlencode = "client_id=%s"\n' "$g" "$CLIENT_ID"
      for kv in "$@"; do k="${kv%%=*}"; v="${kv#*=}"; printf 'data-urlencode = "%s=%s"\n' "$k" "$(cfg_q "$v")"; done
    )
  }
  tok authorization_code "code=$code" "redirect_uri=$ru" "code_verifier=$verifier"
  cp "$T/b" "$T/user_tok"   # the login answer, kept in the private temp dir: the subject token of the agent check
  AT="$(h json "$T/b" access_token)"; RT="$(h json "$T/b" refresh_token)"
  if [ -z "$AT" ] || [ -z "$RT" ]; then bad "step 6: token exchange failed (HTTP $R_CODE)" "./scripts/compose.sh logs --tail=50 keycloak"; return; fi
  if [ "$(hdr access-control-allow-origin)" = "$FRONTEND_ORIGIN" ]; then good "token endpoint answers CORS for $FRONTEND_ORIGIN"
  else bad "token endpoint sends no CORS header for $FRONTEND_ORIGIN: the browser would block the login" "./scripts/keycloak-apply.sh (web_origins of japan-trip-frontend)"; fi
  api_get() { # token path
    fetch_cfg < <(printf 'url = "%s%s"\nheader = "Authorization: Bearer %s"\n' "$API" "$2" "$1")
  }
  api_get "$AT" /users/me
  if [ "$R_CODE" = 200 ] || [ "$R_CODE" = 201 ]; then good "login + GET /users/me with the access token: $R_CODE"
  else bad "GET /users/me with a valid token: $R_CODE (expected 200)" "401: issuer/audience mismatch, check KEYCLOAK_URL and the clock (timedatectl); 5xx: ./scripts/compose.sh logs backend"; fi
  api_get "$AT" /trips
  if [ "$R_CODE" = 200 ]; then good "GET /trips with the access token: 200"
  else bad "GET /trips with a valid token: $R_CODE (expected 200)" "403 email_not_verified: the smoke user's e-mail is not verified (use scripts/add-user.sh); else ./scripts/compose.sh logs backend"; fi
  agent_exchange_check
  tok refresh_token "refresh_token=$RT"
  at2="$(h json "$T/b" access_token)"; rt2="$(h json "$T/b" refresh_token)"
  if [ -n "$at2" ]; then
    api_get "$at2" /users/me
    if [ "$R_CODE" = 200 ]; then good "refresh-token round trip: new access token accepted"; else bad "refreshed access token refused by the API: $R_CODE" "./scripts/compose.sh logs backend"; fi
  else bad "refresh-token grant failed (HTTP $R_CODE)" "realm token settings: ./scripts/keycloak-apply.sh"; at2=""; fi
  rt2="${rt2:-$RT}"
  fetch_cfg < <(
    printf 'url = "%s/logout"\ndata-urlencode = "client_id=%s"\n' "$OIDC" "$CLIENT_ID"
    printf 'data-urlencode = "refresh_token=%s"\n' "$(cfg_q "$rt2")"
  )
  n="$R_CODE"
  tok refresh_token "refresh_token=$rt2"
  if { [ "$n" = 204 ] || [ "$n" = 200 ]; } && [ "$R_CODE" = 400 ]; then good "logout: $n, the refresh token is dead afterwards"
  else bad "logout: HTTP $n, and the refresh token afterwards answered $R_CODE (expected 204 then 400)" "./scripts/compose.sh logs --tail=50 keycloak"; fi
}
if [ -n "${SMOKE_USERNAME:-}" ] && [ -n "${SMOKE_PASSWORD:-}" ]; then
  smoke_login
else
  note "step 6 skipped: SMOKE_USERNAME / SMOKE_PASSWORD not set in .env (create the user once: docs/SELF-HOSTING.md 'Smoke test')"
fi

# ---- summary -------------------------------------------------------------------------------------
say ""
total=$((passed + ${#FAILS[@]}))
if [ "${#FAILS[@]}" -eq 0 ]; then
  ok "Smoke test passed: $passed checks, $warned warning(s)."
  exit 0
fi
fail "SMOKE TEST FAILED: ${#FAILS[@]} of $total checks failed. The site may be broken for users. Nothing was rolled back."
for f in ${FAILS[@]+"${FAILS[@]}"}; do
  fail "${f%%$'\t'*}"
  say "         fix: ${f#*$'\t'}"
done
exit 1
