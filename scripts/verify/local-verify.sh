#!/usr/bin/env bash
# Local verification kit (docs/verification/README.md): the checks that were written but never run where they were
# written. Status of every suite: escrito, sin correr.
#
# Usage: scripts/verify/local-verify.sh [--run] <suite>...
#
#   Without --run (the default) it is a DRY RUN: it prints every command, in order, and executes nothing.
#   With --run it executes them; a failing suite is reported and the next one still runs.
#
# Suites (in the order `all` runs them):
#   tf-test        terraform test of terraform/keycloak (mocked provider, no Keycloak, no secrets)
#   e2e-hermetic   editor-offline-outbox and ux03-open-and-create (mocked Keycloak and API; needs :5173 free)
#   shots          ui-review lint and pictures at 390/768/1280/1920, light and dark (needs :5173 free)
#   stack          start the real stack (VERIFY_STACK=local: local-real-stack.sh, no Docker; docker: the CI scripts)
#   e2e-real       real-stack-recovery (SV-01, IDP-01) and real-stack-collab (QA-02) against the real stack
#   jwt            tampered access tokens against the local API, each must get 401
#   fuzz           Schemathesis over docs/api/openapi.json against the local API, as the local test user
#   zap            OWASP ZAP baseline against the local frontend and API
#   stack-stop     stop the real stack (data kept; `scripts/ci/local-real-stack.sh clean` removes it)
#   all            every suite above, in that order
#
# Targets (all must be LOCAL: localhost, 127.0.0.1, [::1], or a single-label CI service name listed in
# VERIFY_SERVICE_HOSTS, e.g. "backend,frontend,keycloak"; anything else is refused before anything is printed):
#   VERIFY_API_URL (http://localhost:8787)  VERIFY_APP_URL (http://localhost:5173/tplan/)  VERIFY_KC_URL (http://localhost:8280)
# Other environment (all optional):
#   VERIFY_OUT (${TMPDIR:-/tmp}/tplan-verify)   where reports, pictures and tokens go (tokens mode 600)
#   VERIFY_STACK (local|docker)   LRS_DIR (local-real-stack.sh's)   KC_WORK (docker route, ${TMPDIR:-/tmp}/tplan-kc-flow)
#   VERIFY_E2E_FULL_BLOCK=1       run the whole real-stack block of keycloak-flow.yml, not only the two new specs
#   VERIFY_JWT_SKIP_EXPIRED=1     skip the 5-minute wait for a really expired token
#   VERIFY_FUZZ_MAX_EXAMPLES (20) ZAP_IMAGE, SCHEMATHESIS_IMAGE (pinned below; pin the digest on first run)
#   JWT_TOOL_DIR                  a checkout of ticarpi/jwt_tool at JWT_TOOL_REF (cross-check; skipped when unset)
#   JWT_TOOL_COMMIT               the commit that checkout must be at (refused when it differs)
set -euo pipefail

die() { echo "ERROR: $*" >&2; exit 2; }
say() { echo "[local-verify] $*"; }
q() { printf '%q' "$1"; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SUITES_ALL=(tf-test e2e-hermetic shots stack e2e-real jwt fuzz zap stack-stop)

API_URL="${VERIFY_API_URL:-http://localhost:8787}"
APP_URL="${VERIFY_APP_URL:-http://localhost:5173/tplan/}"
KC_URL="${VERIFY_KC_URL:-http://localhost:8280}"
OUT="${VERIFY_OUT:-${TMPDIR:-/tmp}/tplan-verify}"
STACK="${VERIFY_STACK:-local}"
LRS_DIR="${LRS_DIR:-${TMPDIR:-/tmp}/pruebamap-real-stack}"
KC_WORK="${KC_WORK:-${TMPDIR:-/tmp}/tplan-kc-flow}"
API_PORT="${API_PORT:-8787}"
FUZZ_MAX_EXAMPLES="${VERIFY_FUZZ_MAX_EXAMPLES:-20}"
# Pinned by version. Verify on first run that the tag exists and pin the digest (docs/verification/README.md).
ZAP_IMAGE="${ZAP_IMAGE:-ghcr.io/zaproxy/zaproxy:2.16.1}"
SCHEMATHESIS_IMAGE="${SCHEMATHESIS_IMAGE:-schemathesis/schemathesis:v4.1.0}"
JWT_TOOL_REF="${JWT_TOOL_REF:-v2.2.7}"
TF_VERSION_CI="1.9.8" # .github/workflows/keycloak-flow.yml

# --- the guard: only local targets ---------------------------------------------------------------------------------
is_service_host() { # host -> 0 when it is a single-label name listed in VERIFY_SERVICE_HOSTS
  local host="$1" entry entries=()
  IFS=',' read -r -a entries <<< "${VERIFY_SERVICE_HOSTS:-}"
  for entry in "${entries[@]}"; do
    entry="$(printf '%s' "$entry" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
    [[ "$entry" =~ ^[a-z][a-z0-9-]{0,62}$ ]] || continue
    [ "$entry" = "$host" ] && return 0
  done
  return 1
}

local_url_ok() { # url -> 0 when http(s) to localhost, 127.0.0.1, [::1] or a listed CI service name
  local url="$1" rest authority host port
  case "$url" in http://*|https://*) ;; *) return 1 ;; esac
  case "$url" in *[[:space:]]*|*\\*) return 1 ;; esac
  rest="${url#*://}"
  authority="${rest%%[/?#]*}"
  [ -n "$authority" ] || return 1
  case "$authority" in *@*) return 1 ;; esac
  if [ "${authority#\[}" != "$authority" ]; then
    host="${authority%%]*}]"
  else
    host="${authority%%:*}"
  fi
  port="${authority#"$host"}"
  case "$port" in "") ;; :[0-9]*) case "${port#:}" in *[!0-9]*) return 1 ;; esac ;; *) return 1 ;; esac
  host="$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')"
  case "$host" in localhost|127.0.0.1|"[::1]") return 0 ;; esac
  is_service_host "$host"
}

require_local() { # label url
  local_url_ok "$2" || die "$1=$2 is not a local target, refused: only localhost, 127.0.0.1, [::1] or a single-label CI service name listed in VERIFY_SERVICE_HOSTS"
}

# --- arguments -----------------------------------------------------------------------------------------------------
RUN=0
SUITES=()
for arg in "$@"; do
  case "$arg" in
    --run) RUN=1 ;;
    -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    all) SUITES+=("${SUITES_ALL[@]}") ;;
    tf-test|e2e-hermetic|shots|stack|e2e-real|jwt|fuzz|zap|stack-stop) SUITES+=("$arg") ;;
    *) die "unknown argument '$arg' (suites: ${SUITES_ALL[*]} all; --run; --help)" ;;
  esac
done
[ "${#SUITES[@]}" -gt 0 ] || die "name at least one suite (${SUITES_ALL[*]} all); add --run to execute"

require_local VERIFY_API_URL "$API_URL"
require_local VERIFY_APP_URL "$APP_URL"
require_local VERIFY_KC_URL "$KC_URL"
case "$STACK" in local|docker) ;; *) die "VERIFY_STACK must be local or docker" ;; esac
[[ "$FUZZ_MAX_EXAMPLES" =~ ^[0-9]+$ ]] || die "VERIFY_FUZZ_MAX_EXAMPLES must be a number"
API_URL="${API_URL%/}"
KC_URL="${KC_URL%/}"

if [ "$STACK" = local ]; then
  ENV_FILE="$LRS_DIR/run-env.sh"
  ENV_LOAD="{ set -a; . $(q "$ENV_FILE"); set +a; }"
  STACK_START="$(q "$REPO/scripts/ci/local-real-stack.sh") start"
  STACK_STOP="$(q "$REPO/scripts/ci/local-real-stack.sh") stop"
  RESTART_BACKEND="KC_WORK=$(q "$LRS_DIR/work") API_PORT=$API_PORT $(q "$REPO/scripts/ci/registration-stack.sh") restart-backend"
else
  ENV_FILE="$KC_WORK/e2e.env"
  ENV_LOAD="{ set -a; . $(q "$ENV_FILE"); set +a; }"
  KCF="export KC_WORK=$(q "$KC_WORK") KC_PORT=8280 KC_MGMT_PORT=9200 API_PORT=$API_PORT"
  STACK_START="$KCF && mkdir -p \"\$KC_WORK\" && $(q "$REPO/scripts/ci/keycloak-flow.sh") start && $(q "$REPO/scripts/ci/keycloak-flow.sh") apply && $(q "$REPO/scripts/ci/registration-stack.sh") start"
  STACK_STOP="$KCF && $(q "$REPO/scripts/ci/registration-stack.sh") stop; $(q "$REPO/scripts/ci/keycloak-flow.sh") stop"
  RESTART_BACKEND="$KCF && $(q "$REPO/scripts/ci/registration-stack.sh") restart-backend"
fi

# --- running -------------------------------------------------------------------------------------------------------
step() { # shell text: printed always, executed only with --run; a failing step fails its suite (status 1)
  printf '+ %s\n' "$1"
  if [ "$RUN" = 1 ]; then
    bash -o pipefail -c "$1" || { echo "[local-verify] step failed (exit $?)" >&2; return 1; }
  fi
}

need_env_file() { # the real stack's env exists and points at local targets (reads only these two non-secret keys)
  [ "$RUN" = 1 ] || return 0
  [ -f "$ENV_FILE" ] || die "no $ENV_FILE: start the real stack first ($0 --run stack)"
  local key value
  for key in KEYCLOAK_URL E2E_API_URL; do
    value="$(sed -n "s/^${key}=//p" "$ENV_FILE" | tail -n 1)"
    [ -z "$value" ] || require_local "$key (in $ENV_FILE)" "$value"
  done
}

need_port_5173_free() {
  [ "$RUN" = 1 ] || return 0
  if curl -s -o /dev/null -m 2 "http://localhost:5173/tplan/"; then
    die "something already answers on :5173 (the real stack's preview?): stop it first, these specs start their own preview"
  fi
}

need_tool() { [ "$RUN" = 1 ] || return 0; command -v "$1" >/dev/null 2>&1 || die "missing $1 (prerequisites: docs/verification/README.md)"; }

warn_unpinned() { # image
  case "$1" in *@sha256:*) ;; *) say "note: $1 is pinned by tag only; pin its digest (docs/verification/README.md)" ;; esac
}

tf_dir_has_local_files() { # a real tfvars or a state in terraform/keycloak would be picked up by terraform: refuse
  ( shopt -s nullglob; cd "$REPO/terraform/keycloak" && f=(./*.tfvars ./*.tfvars.json ./*.tfstate ./*.tfstate.*); [ "${#f[@]}" -gt 0 ] )
}

# The hermetic suites share one CI-like build; the main loop sets NEEDS_BUILD for the first of them only.
NEEDS_BUILD=0
build_frontend() {
  [ "$NEEDS_BUILD" = 1 ] || return 0
  step "cd $(q "$REPO") && VITE_API_URL=http://localhost:8787/api VITE_KEYCLOAK_URL=http://localhost:8080 VITE_KEYCLOAK_REALM=japan-trip VITE_KEYCLOAK_CLIENT_ID=japan-trip-frontend VITE_SPANISH_UI=true npm run build:frontend"
}

pw() { # report-name, then the playwright arguments: hermetic run (Playwright starts `vite preview` because CI=1)
  local name="$1"; shift
  step "cd $(q "$REPO/tests") && CI=1 SKIP_REAL_AUTH=1 PLAYWRIGHT_HTML_OUTPUT_DIR=$(q "$OUT/$name/html") PLAYWRIGHT_HTML_OPEN=never npx playwright test $* --project=chromium --retries=0 --reporter=list,html --output=$(q "$OUT/$name/results")"
}

suite_tf_test() {
  need_tool terraform
  if tf_dir_has_local_files; then
    if [ "$RUN" = 1 ]; then die "terraform/keycloak holds a *.tfvars or a state file: run terraform test from a clean checkout (git worktree add)"; fi
    say "note: terraform/keycloak holds a *.tfvars or a state file; --run will refuse (use a clean checkout)"
  fi
  if [ "$RUN" = 1 ] && ! terraform version | head -n 1 | grep -q "v${TF_VERSION_CI}\$"; then
    say "note: CI runs Terraform ${TF_VERSION_CI}; this is $(terraform version | head -n 1)"
  fi
  step "TF_DATA_DIR=$(q "$OUT/tf-data") terraform -chdir=$(q "$REPO/terraform/keycloak") init -input=false -lockfile=readonly -no-color"
  step "TF_DATA_DIR=$(q "$OUT/tf-data") terraform -chdir=$(q "$REPO/terraform/keycloak") test -no-color | tee $(q "$OUT/terraform-test.log")"
}

suite_e2e_hermetic() {
  need_tool npx
  need_port_5173_free
  build_frontend
  pw e2e-hermetic e2e/editor-offline-outbox.spec.ts e2e/ux03-open-and-create.spec.ts
}

suite_shots() {
  need_tool npx
  need_port_5173_free
  build_frontend
  pw ui-lint e2e/ui-layout-lint.spec.ts e2e/controls-consistency.spec.ts e2e/trip-page-edges.spec.ts
  step "cd $(q "$REPO/tests") && CI=1 SKIP_REAL_AUTH=1 UI_SHOTS_DIR=$(q "$OUT/ui-shots") npx playwright test e2e/ui-review-shots.spec.ts --project=chromium --retries=0"
  step "n=\$(find $(q "$OUT/ui-shots") -name '*.png' | wc -l); echo \"\$n pictures in $(q "$OUT/ui-shots") (expected 120)\"; [ \"\$n\" -eq 120 ]"
}

suite_stack() {
  if [ "$STACK" = docker ]; then need_tool docker; fi
  step "$STACK_START"
}

suite_stack_stop() {
  step "$STACK_STOP"
}

suite_e2e_real() {
  need_tool npx
  need_env_file
  local specs="e2e/real-stack-recovery.spec.ts e2e/real-stack-collab.spec.ts"
  if [ "${VERIFY_E2E_FULL_BLOCK:-}" = 1 ]; then
    specs="e2e/real-stack-journeys.spec.ts e2e/real-stack-sessions.spec.ts e2e/real-stack-account.spec.ts e2e/real-stack-trips.spec.ts $specs"
  fi
  step "$RESTART_BACKEND"
  step "cd $(q "$REPO/tests") && $ENV_LOAD && export CI_KEYCLOAK=1 CI_BACKEND=1 SKIP_REAL_AUTH=true PW_NO_WEBSERVER=1 && PLAYWRIGHT_HTML_OUTPUT_DIR=$(q "$OUT/e2e-real/html") PLAYWRIGHT_HTML_OPEN=never npx playwright test $specs --project=chromium --retries=0 --workers=1 --reporter=list,html --output=$(q "$OUT/e2e-real/results")"
}

suite_jwt() {
  need_tool node
  need_env_file
  local tt kc jwt
  tt="node $(q "$REPO/scripts/verify/tamper-token.mjs")"
  kc="node $(q "$REPO/scripts/verify/kc-local.mjs")"
  jwt="$(q "$OUT/jwt")"
  step "mkdir -p $jwt && chmod 700 $(q "$OUT") $jwt && rm -f $jwt/*.jwt"
  if [ "${VERIFY_JWT_SKIP_EXPIRED:-}" != 1 ]; then
    step "cd $(q "$REPO") && $ENV_LOAD && node scripts/verify/local-token.mjs --out $(q "$OUT/token-expiring")"
    step "$tt wait-expiry --token-file $(q "$OUT/token-expiring") && cp $(q "$OUT/token-expiring") $jwt/expired-signed.jwt"
  fi
  step "cd $(q "$REPO") && $ENV_LOAD && node scripts/verify/local-token.mjs --out $(q "$OUT/token")"
  step "$tt pubkey --jwks $(q "$KC_URL/realms/japan-trip/protocol/openid-connect/certs") --token-file $(q "$OUT/token") > $(q "$OUT/realm-pub.pem")"
  step "$tt forge --token-file $(q "$OUT/token") --pem $(q "$OUT/realm-pub.pem") --out-dir $jwt"
  step "cd $(q "$REPO") && $ENV_LOAD && $kc master-token --out $jwt/wrong-issuer-signed.jwt"
  step "cd $(q "$REPO") && $ENV_LOAD && $kc client-token --out $jwt/wrong-audience-signed.jwt"
  step "$tt probe --api $(q "$API_URL") --token-file $(q "$OUT/token") --dir $jwt | tee $(q "$OUT/jwt-probe.txt")"
  if [ -z "${JWT_TOOL_DIR:-}" ]; then
    say "jwt_tool cross-check skipped: set JWT_TOOL_DIR to a checkout of ticarpi/jwt_tool at $JWT_TOOL_REF (docs/verification/README.md)"
    return 0
  fi
  if [ "$RUN" = 1 ]; then
    [ -f "$JWT_TOOL_DIR/jwt_tool.py" ] || die "no jwt_tool.py in JWT_TOOL_DIR=$JWT_TOOL_DIR"
    local head
    head="$(git -C "$JWT_TOOL_DIR" rev-parse HEAD)"
    if [ -n "${JWT_TOOL_COMMIT:-}" ] && [ "$head" != "$JWT_TOOL_COMMIT" ]; then die "jwt_tool is at $head, JWT_TOOL_COMMIT says $JWT_TOOL_COMMIT"; fi
    say "jwt_tool at commit $head (pin it with JWT_TOOL_COMMIT=$head)"
  fi
  local jt log mode
  # -np: no proxy (jwt_tool's default config proxies through 127.0.0.1:8080, the dev Keycloak's port).
  jt="python3 $(q "$JWT_TOOL_DIR/jwt_tool.py") -np -t $(q "$API_URL/api/users/me") -rh \"Authorization: Bearer \$(cat $(q "$OUT/token"))\""
  log="$(q "$OUT/jwt_tool.txt")"
  step ": > $log"
  for mode in "-X a" "-X n" "-X k -pk $(q "$OUT/realm-pub.pem")" "-I -pc iss -pv http://localhost:1/realms/other" "-I -pc aud -pv not-this-api" "-I -pc exp -pv 1"; do
    step "$jt $mode | tee -a $log"
  done
  step "if grep -E 'Response Code: [23][0-9]{2}' $log; then echo 'jwt_tool: a tampered token was accepted' >&2; exit 1; fi"
}

suite_fuzz() {
  need_tool docker
  need_tool node
  need_env_file
  warn_unpinned "$SCHEMATHESIS_IMAGE"
  local st kc
  st="$(q "$OUT/schemathesis")"
  kc="node $(q "$REPO/scripts/verify/kc-local.mjs")"
  step "mkdir -p $st/report && chmod 777 $st $st/report && rm -f $(q "$OUT/lifespan.prev")"
  step "node $(q "$REPO/scripts/verify/fuzz-spec.mjs") $(q "$REPO/docs/api/openapi.json") $st/openapi.fuzz.json"
  step "$RESTART_BACKEND"
  # One step, so the realm's token lifespan is restored even when the run fails.
  step "cd $(q "$REPO") && $ENV_LOAD && rc=1 && $kc set-lifespan 1200 --save $(q "$OUT/lifespan.prev") && node scripts/verify/local-token.mjs --out $(q "$OUT/token") && { rc=0; docker run --rm --network host -v $st:/work $(q "$SCHEMATHESIS_IMAGE") run /work/openapi.fuzz.json --url $(q "$API_URL") -H \"Authorization: Bearer \$(cat $(q "$OUT/token"))\" --checks all --max-examples $FUZZ_MAX_EXAMPLES --workers 1 --report junit --report-dir /work/report || rc=\$?; }; [ ! -f $(q "$OUT/lifespan.prev") ] || $kc restore-lifespan --from $(q "$OUT/lifespan.prev"); exit \$rc"
}

suite_zap() {
  need_tool docker
  warn_unpinned "$ZAP_IMAGE"
  local zap run
  zap="$(q "$OUT/zap")"
  run="docker run --rm --network host -v $zap:/zap/wrk:rw $(q "$ZAP_IMAGE") zap-baseline.py -c zap-rules.tsv -I"
  step "mkdir -p $zap && chmod 777 $zap && cp $(q "$REPO/scripts/verify/zap-rules.tsv") $zap/"
  step "$run -t $(q "$APP_URL") -r zap-frontend.html -J zap-frontend.json -w zap-frontend.md"
  step "$run -t $(q "$API_URL/api/health") -r zap-api.html -J zap-api.json -w zap-api.md"
}

run_suite() {
  case "$1" in
    tf-test) suite_tf_test ;;
    e2e-hermetic) suite_e2e_hermetic ;;
    shots) suite_shots ;;
    stack) suite_stack ;;
    e2e-real) suite_e2e_real ;;
    jwt) suite_jwt ;;
    fuzz) suite_fuzz ;;
    zap) suite_zap ;;
    stack-stop) suite_stack_stop ;;
  esac
}

# --- main ----------------------------------------------------------------------------------------------------------
if [ "$RUN" = 1 ]; then
  say "RUN: executing against API $API_URL, app $APP_URL, Keycloak $KC_URL (stack: $STACK); output in $OUT"
  mkdir -p "$OUT"
else
  say "DRY RUN: printing the commands only (add --run to execute). Output would go to $OUT"
fi

declare -a RESULTS=()
failed=0
built=0
for s in "${SUITES[@]}"; do
  echo
  say "== $s"
  NEEDS_BUILD=0
  case "$s" in e2e-hermetic|shots) [ "$built" = 1 ] || NEEDS_BUILD=1 ;; esac
  set +e
  ( set -e; run_suite "$s" )
  rc=$?
  set -e
  if [ "$rc" = 2 ]; then exit 2; fi # a refusal (die) stops everything
  if [ "$NEEDS_BUILD" = 1 ] && [ "$rc" = 0 ]; then built=1; fi
  if [ "$rc" = 0 ]; then RESULTS+=("ok    $s"); else RESULTS+=("FAIL  $s (exit $rc)"); failed=1; fi
done

echo
if [ "$RUN" = 1 ]; then
  say "summary:"
  printf '  %s\n' "${RESULTS[@]}"
  exit "$failed"
fi
say "dry run done: nothing was executed (escrito, sin correr)"
