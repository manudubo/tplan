#!/usr/bin/env bash
# Tests for local-verify.sh: it refuses every target that is not local (before printing or running anything), a dry
# run is the default and executes nothing, a token is never expanded into a printed command, terraform test refuses a
# directory with real tfvars or state, and a failing suite does not stop the next one. Stub tools only: nothing here
# reaches a network, Docker, Terraform or a browser.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/local-verify.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fail=0
ok() { echo "ok - $1"; }
bad() { echo "not ok - $1" >&2; fail=1; }

# Stub tools: each records its call; docker fails, terraform succeeds.
mkdir -p "$work/bin"
for t in docker terraform npx curl python3; do
  cat > "$work/bin/$t" <<EOF
#!/usr/bin/env bash
echo "$t \$*" >> "$work/calls"
case "$t" in
  docker) exit 1 ;;
  terraform) [ "\${1:-}" = version ] && echo "Terraform v1.9.8"; exit 0 ;;
  curl) exit 7 ;;
esac
exit 0
EOF
  chmod +x "$work/bin/$t"
done
export PATH="$work/bin:$PATH"

# Every run below uses a copy of the script in a scratch tree that holds no other script of the repo: even if the guard
# regressed, a --run could only reach the stubs above and missing files, never the real stack scripts.
tree="$work/tree"
mkdir -p "$tree/scripts/verify" "$tree/terraform/keycloak"
cp "$script" "$here/zap-rules.tsv" "$tree/scripts/verify/"
touch "$tree/terraform/keycloak/local.tfvars.example"
script="$tree/scripts/verify/local-verify.sh"
export VERIFY_OUT="$work/out"
unset VERIFY_API_URL VERIFY_APP_URL VERIFY_KC_URL VERIFY_SERVICE_HOSTS

lv() { # env assignments... -- args... -> stdout in $out, stderr in $err, status in $rc
  local envs=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  shift
  out="$(env "${envs[@]}" "$script" "$@" 2>"$work/err")"
  rc=$?
  err="$(cat "$work/err")"
}
no_calls() { [ ! -s "$work/calls" ]; }

# --- refusal of non-local targets --------------------------------------------------------------------------------
for var in VERIFY_API_URL VERIFY_APP_URL VERIFY_KC_URL; do
  for url in \
    'https://manudubo.github.io/tplan/' \
    'http://localhost.evil.example:8787' \
    'http://127.0.0.1.nip.io/' \
    'http://user:pw@localhost:8787' \
    'http://localhost:8787@evil.example/' \
    'http://evil.example#@localhost' \
    'ftp://localhost/' \
    'localhost:8787' \
    'http://box.tail1234.ts.net/api' \
    'http://192.168.1.10:8787' \
    'http://[::2]:8787' \
    'http://localhost:87x7' \
    'http://local host/' \
    'http://backend:8787'; do
    rm -f "$work/calls"
    lv "$var=$url" -- --run all
    if [ "$rc" = 2 ] && [[ "$err" == *"is not a local target, refused"* ]] && [[ "$out" != *"+ "* ]] && no_calls; then
      ok "$var=$url is refused before anything is printed or run"
    else
      bad "$var=$url is refused before anything is printed or run (rc=$rc, out=${out:0:80}, err=${err:0:120})"
    fi
  done
done

# --- local targets are accepted -----------------------------------------------------------------------------------
for url in 'http://localhost:8787' 'http://127.0.0.1:8787/' 'http://[::1]:8787' 'http://LOCALHOST:8787' 'https://localhost'; do
  lv "VERIFY_API_URL=$url" -- jwt
  if [ "$rc" = 0 ]; then ok "$url is accepted"; else bad "$url is accepted (rc=$rc, err=$err)"; fi
done

lv "VERIFY_API_URL=http://backend:8787" "VERIFY_SERVICE_HOSTS=frontend, backend" -- fuzz
if [ "$rc" = 0 ] && [[ "$out" == *"--url http://backend:8787"* ]]; then ok "a listed CI service name is accepted"; else bad "a listed CI service name is accepted (rc=$rc, err=$err)"; fi

lv "VERIFY_API_URL=http://api.example.com" "VERIFY_SERVICE_HOSTS=api.example.com" -- fuzz
if [ "$rc" = 2 ]; then ok "a dotted name in VERIFY_SERVICE_HOSTS does not make a public host local"; else bad "a dotted name in VERIFY_SERVICE_HOSTS does not make a public host local (rc=$rc)"; fi

# --- dry run is the default and runs nothing ----------------------------------------------------------------------
rm -f "$work/calls"
lv -- all
if [ "$rc" = 0 ] && [[ "$out" == *"DRY RUN"* ]] && [[ "$out" == *"+ "* ]] && no_calls && [ ! -e "$VERIFY_OUT" ]; then
  ok "dry run prints the commands and executes nothing"
else
  bad "dry run prints the commands and executes nothing (rc=$rc, calls: $(cat "$work/calls" 2>/dev/null))"
fi
for s in tf-test e2e-hermetic shots stack e2e-real jwt fuzz zap stack-stop; do
  if [[ "$out" == *"== $s"* ]]; then ok "all includes $s"; else bad "all includes $s"; fi
done
if [ "$(grep -c 'npm run build:frontend' <<<"$out")" = 1 ]; then ok "the hermetic suites share one build"; else bad "the hermetic suites share one build"; fi
# shellcheck disable=SC2016 # the literal text of the printed command
if [[ "$out" == *'Bearer $(cat '* ]] && [[ "$out" != *"Bearer ey"* ]]; then ok "tokens are read from files at run time, never printed"; else bad "tokens are read from files at run time, never printed"; fi
for spec in real-stack-recovery real-stack-collab editor-offline-outbox ux03-open-and-create ui-review-shots; do
  if [[ "$out" == *"e2e/$spec.spec.ts"* ]]; then ok "dry run names $spec"; else bad "dry run names $spec"; fi
done

lv -- nonsense
if [ "$rc" = 2 ]; then ok "an unknown suite is refused"; else bad "an unknown suite is refused (rc=$rc)"; fi
lv --
if [ "$rc" = 2 ]; then ok "no suite is refused"; else bad "no suite is refused (rc=$rc)"; fi

# --- run mode ------------------------------------------------------------------------------------------------------

rm -f "$work/calls"
out="$("$script" --run zap tf-test 2>"$work/err")"; rc=$?
if [ "$rc" = 1 ] && [[ "$out" == *"FAIL  zap"* ]] && [[ "$out" == *"ok    tf-test"* ]] && grep -q '^terraform .* test -no-color' "$work/calls"; then
  ok "a failing suite is reported and the next one still runs"
else
  bad "a failing suite is reported and the next one still runs (rc=$rc, out=$out)"
fi

touch "$tree/terraform/keycloak/production.tfvars"
rm -f "$work/calls"
out="$("$script" --run tf-test 2>"$work/err")"; rc=$?
if [ "$rc" = 2 ] && grep -q 'clean checkout' "$work/err" && ! grep -q '^terraform .*init' "$work/calls" 2>/dev/null; then
  ok "terraform test refuses a directory with a real tfvars"
else
  bad "terraform test refuses a directory with a real tfvars (rc=$rc, err=$(cat "$work/err"))"
fi
rm -f "$tree/terraform/keycloak/production.tfvars"

out="$(VERIFY_OUT="$work/out2" LRS_DIR="$work/no-stack" "$script" --run jwt 2>"$work/err")"; rc=$?
if [ "$rc" = 2 ] && grep -q 'start the real stack first' "$work/err"; then
  ok "the real-stack suites refuse to run without the stack's env"
else
  bad "the real-stack suites refuse to run without the stack's env (rc=$rc, err=$(cat "$work/err"))"
fi

mkdir -p "$work/stack"
printf 'KEYCLOAK_URL=https://auth.example.org\nE2E_API_URL=http://localhost:8787\n' > "$work/stack/run-env.sh"
out="$(LRS_DIR="$work/stack" "$script" --run jwt 2>"$work/err")"; rc=$?
if [ "$rc" = 2 ] && grep -q 'KEYCLOAK_URL (in .*is not a local target' "$work/err"; then
  ok "a stack env that points at a non-local Keycloak is refused"
else
  bad "a stack env that points at a non-local Keycloak is refused (rc=$rc, err=$(cat "$work/err"))"
fi

exit "$fail"
