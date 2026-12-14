#!/usr/bin/env bash
# Tests for scripts/ci/docker-pull-retry.sh against a stub `docker` first on PATH
# (no Docker daemon, no network, no real sleeping).
#
#   bash scripts/ci/docker-pull-retry.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/docker-pull-retry.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
pass=0; failn=0
t_ok() { printf 'ok   %s\n' "$1"; pass=$((pass + 1)); }
t_fail() { printf 'FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '     %s\n' "$2"; failn=$((failn + 1)); }
expect_eq() { if [ "$2" = "$3" ]; then t_ok "$1"; else t_fail "$1" "expected '$2', got '$3'"; fi; }
expect_has() { case "$3" in *"$2"*) t_ok "$1" ;; *) t_fail "$1" "missing '$2' in: $3" ;; esac; }

mkdir -p "$WORK/bin"
# Stub docker. STUB_FAILS pulls fail with STUB_MSG (exit 125, like the daemon), then succeed.
# An image counts as present after a successful pull or load.
cat > "$WORK/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$STUB_DIR/docker.log"
key() { printf '%s' "$1" | tr -c 'A-Za-z0-9' '_'; }
case "$1 $2" in
  "image inspect")
    if [ "$3" = --format ]; then cat "$STUB_DIR/digests-$(key "$5")" 2>/dev/null; else [ -e "$STUB_DIR/present-$(key "$3")" ]; fi ;;
  "pull "*)
    n=$(( $(cat "$STUB_DIR/pulls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB_DIR/pulls"
    # STUB_FAIL_PREFIX limits the failures to references starting with it (a rate-limited registry).
    if [ -n "${STUB_FAIL_PREFIX:-}" ] && [ "${2#"$STUB_FAIL_PREFIX"}" = "$2" ]; then :
    elif [ "$n" -le "${STUB_FAILS:-0}" ] || [ -n "${STUB_FAIL_PREFIX:-}" ]; then echo "${STUB_MSG:-boom}" >&2; exit 125; fi
    touch "$STUB_DIR/present-$(key "$2")"
    # A pull by digest records that digest as the image's RepoDigest, like the daemon.
    case "$2" in *@sha256:*) n2="${2%@*}"; printf '%s@%s\n' "${n2%:*}" "${2##*@}" > "$STUB_DIR/digests-$(key "$2")" ;; esac
    echo "Status: Downloaded newer image for $2" ;;
  "tag "*) touch "$STUB_DIR/present-$(key "$3")" ;;
  "save -o") echo "$4" > "$3" ;;
  "load -i") [ -s "$3" ] || exit 1; touch "$STUB_DIR/present-$(key "$(cat "$3")")" ;;
  *) echo "unexpected docker $*" >&2; exit 99 ;;
esac
EOF
# Never really sleep: record the requested delays instead.
cat > "$WORK/bin/sleep" <<'EOF'
#!/usr/bin/env bash
echo "$1" >> "$STUB_DIR/sleeps"
EOF
chmod +x "$WORK/bin/docker" "$WORK/bin/sleep"

IMG="registry.example/team/app:1.2.3"
run() { # <fails> <message> [extra env KEY=VAL...] -- images... ; sets out, rc, pulls, sleeps
  local fails="$1" msg="$2"; shift 2
  rm -rf "$WORK/stub"; mkdir -p "$WORK/stub"
  out="$(env PATH="$WORK/bin:$PATH" STUB_DIR="$WORK/stub" STUB_FAILS="$fails" STUB_MSG="$msg" "$@" 2>&1)"; rc=$?
  pulls="$(cat "$WORK/stub/pulls" 2>/dev/null || echo 0)"
  sleeps="$(tr '\n' ' ' 2>/dev/null < "$WORK/stub/sleeps")"
}

RATE="Error response from daemon: toomanyrequests: Rate exceeded"

run 0 "" "$SCRIPT" "$IMG"
expect_eq "pulls once and succeeds when the registry answers" "0 1 " "$rc $pulls "
expect_eq "  without sleeping" "" "$sleeps"

run 3 "$RATE" "$SCRIPT" "$IMG"
expect_eq "rate limit three times, then success: exit 0 after 4 pulls" "0 4" "$rc $pulls"
expect_eq "  backs off 5, 15, 45 seconds" "5 15 45 " "$sleeps"
expect_has "  prints the failing reason" "toomanyrequests: Rate exceeded" "$out"

run 99 "$RATE" "$SCRIPT" "$IMG"
expect_eq "persistent rate limit: stops at the default 5 attempts, exit 1" "1 5" "$rc $pulls"
expect_eq "  backs off 5, 15, 45, 90 seconds" "5 15 45 90 " "$sleeps"
expect_has "  says it gave up after 5 attempts" "still failing after 5 attempts" "$out"

run 99 "$RATE" DOCKER_PULL_ATTEMPTS=2 DOCKER_PULL_DELAYS="1 2 3" "$SCRIPT" "$IMG"
expect_eq "DOCKER_PULL_ATTEMPTS is honoured" "1 2 1 " "$rc $pulls $sleeps"

run 99 "$RATE" DOCKER_PULL_ATTEMPTS=4 DOCKER_PULL_DELAYS="7" "$SCRIPT" "$IMG"
expect_eq "the last delay repeats when there are fewer delays than attempts" "7 7 7 " "$sleeps"

for msg in "manifest unknown: manifest unknown" \
           "Error response from daemon: pull access denied for x, repository does not exist" \
           "Error response from daemon: unauthorized: authentication required" \
           "Error response from daemon: manifest for x:9 not found: manifest unknown" \
           "Error response from daemon: invalid reference format"; do
  run 99 "$msg" "$SCRIPT" "$IMG"
  expect_eq "fails fast, no retry: ${msg#Error response from daemon: }" "1 1 " "$rc $pulls $sleeps"
  expect_has "  prints the reason" "${msg#Error response from daemon: }" "$out"
done

run 99 "something unexpected" "$SCRIPT" "$IMG"
expect_eq "an unrecognised error is not retried either" "1 1" "$rc $pulls"
expect_has "  and is reported" "not a rate-limit or network error" "$out"

for msg in "Get \"https://x/v2/\": net/http: TLS handshake timeout" \
           "error pulling image: read tcp 1.2.3.4:5->6.7.8.9:443: connection reset by peer" \
           "received unexpected HTTP status: 503 Service Unavailable" \
           "dial tcp: lookup registry-1.docker.io: no such host" \
           "Head \"https://x\": unexpected EOF"; do
  run 1 "$msg" "$SCRIPT" "$IMG"
  expect_eq "network error is retried: ${msg:0:50}" "0 2" "$rc $pulls"
done

run 0 "" "$SCRIPT" "$IMG" "${IMG}-b"
expect_eq "several images: each is pulled" "0 2" "$rc $pulls"
run 99 "manifest unknown" "$SCRIPT" "$IMG" "${IMG}-b"
expect_eq "several images: one failure does not skip the others, exit 1" "1 2" "$rc $pulls"

# An image already on the machine is not pulled again.
rm -rf "$WORK/stub"; mkdir -p "$WORK/stub"
out="$(env PATH="$WORK/bin:$PATH" STUB_DIR="$WORK/stub" "$SCRIPT" "$IMG" "$IMG" 2>&1)"
expect_eq "second run in the same job reuses the first pull" 1 "$(cat "$WORK/stub/pulls")"
expect_has "  and says so" "already present" "$out"

# Cache directory: written after a pull, used (no pull) on the next job.
rm -rf "$WORK/cache"
run 0 "" DOCKER_IMAGE_CACHE_DIR="$WORK/cache" "$SCRIPT" "$IMG"
expect_eq "cache: a successful pull is saved as a tarball" 1 "$(find "$WORK/cache" -name '*.tar' | wc -l | tr -d ' ')"
run 0 "" DOCKER_IMAGE_CACHE_DIR="$WORK/cache" "$SCRIPT" "$IMG"
expect_eq "cache: next run loads the tarball and does not pull" "0 0" "$rc $pulls"
expect_has "  and says so" "loaded from cache" "$out"
find "$WORK/cache" -name '*.tar' -exec sh -c ': > "$1"' _ {} \;
run 0 "" DOCKER_IMAGE_CACHE_DIR="$WORK/cache" "$SCRIPT" "$IMG"
expect_eq "cache: a corrupt tarball falls back to a pull" "0 1" "$rc $pulls"
expect_has "  and says why" "cached tarball unusable" "$out"

run 0 "" "$SCRIPT"
expect_eq "no image given is a usage error" 2 "$rc"

# --- mirror fallback when the primary registry keeps rate-limiting ---------------------------
ECR="public.ecr.aws/docker/library/postgres:16-alpine"
DL="Error response from daemon: toomanyrequests: Data limit exceeded"
run 0 "$DL" env STUB_FAIL_PREFIX="public.ecr.aws/" DOCKER_PULL_ATTEMPTS=3 "$SCRIPT" "$ECR"
expect_eq "primary rate-limited on every attempt: falls back to a mirror and succeeds" "0" "$rc"
expect_has "  says which mirror it used" "through the mirror mirror.gcr.io/library/postgres:16-alpine" "$out"
expect_has "  retags the mirror image to the requested name" "tag mirror.gcr.io/library/postgres:16-alpine $ECR" "$(cat "$WORK/stub/docker.log")"
expect_eq "  three primary attempts, then one mirror pull" "4" "$pulls"

run 0 "$DL" env STUB_FAIL_PREFIX="public.ecr.aws/" DOCKER_PULL_ATTEMPTS=1 DOCKER_IMAGE_CACHE_DIR="$WORK/cache" "$SCRIPT" "$ECR"
expect_eq "mirror success is cached under the requested name" "0 1" "$rc $(find "$WORK/cache" -name "*postgres*" 2>/dev/null | wc -l)"

run 0 "manifest unknown: manifest unknown" env STUB_FAIL_PREFIX="public.ecr.aws/" "$SCRIPT" "$ECR"
expect_eq "a fatal error on the primary never tries a mirror" "1 1" "$rc $pulls"

run 0 "$DL" env STUB_FAIL_PREFIX="" DOCKER_PULL_ATTEMPTS=2 "$SCRIPT" "quay.io/keycloak/keycloak:26.6.1"
expect_eq "images without a mirror (quay.io) keep failing after the primary attempts" "0" "$rc"
run 3 "$DL" env DOCKER_PULL_ATTEMPTS=2 "$SCRIPT" "quay.io/keycloak/keycloak:26.6.1"
expect_eq "  a non-mirrorable image that stays rate-limited exits 1 after its attempts only" "1 2" "$rc $pulls"

run 99 "$DL" env DOCKER_PULL_ATTEMPTS=1 DOCKER_MIRROR_ATTEMPTS=1 "$SCRIPT" "$ECR"
expect_eq "every registry rate-limited: exit 1 after primary + both mirrors" "1 3" "$rc $pulls"

# --- OPS-03: an image pinned by digest is reused only when its RepoDigest is the pinned one ----
D1="sha256:$(printf '%064d' 1)"; D2="sha256:$(printf '%064d' 2)"
PINNED="registry.example/team/app:1.2.3@$D1"
pkey() { printf '%s' "$1" | tr -c 'A-Za-z0-9' '_'; }
rm -rf "$WORK/stub"; mkdir -p "$WORK/stub"
out="$(env PATH="$WORK/bin:$PATH" STUB_DIR="$WORK/stub" "$SCRIPT" "$PINNED" "$PINNED" 2>&1)"
expect_eq "pinned: pulled once, then reused within the job" 1 "$(cat "$WORK/stub/pulls")"
expect_has "  the reuse says the digest was verified" "already present, digest verified" "$out"
# A job on a persistent runner retagged something else under the pinned name (poisoned store).
rm -rf "$WORK/stub"; mkdir -p "$WORK/stub"
touch "$WORK/stub/present-$(pkey "$PINNED")"
printf 'registry.example/team/app@%s\n' "$D2" > "$WORK/stub/digests-$(pkey "$PINNED")"
out="$(env PATH="$WORK/bin:$PATH" STUB_DIR="$WORK/stub" "$SCRIPT" "$PINNED" 2>&1)"; rc=$?
expect_eq "pinned: a local image whose RepoDigest differs is pulled again, not reused" "0 1" "$rc $(cat "$WORK/stub/pulls" 2>/dev/null || echo 0)"
expect_has "  and says why" "no RepoDigest matches the pinned digest" "$out"
rm -rf "$WORK/stub"; mkdir -p "$WORK/stub"
touch "$WORK/stub/present-$(pkey "$PINNED")"
out="$(env PATH="$WORK/bin:$PATH" STUB_DIR="$WORK/stub" "$SCRIPT" "$PINNED" 2>&1)"
expect_eq "pinned: a local image without any RepoDigest (built or loaded here) is pulled again" 1 "$(cat "$WORK/stub/pulls" 2>/dev/null || echo 0)"
rm -rf "$WORK/stub"; mkdir -p "$WORK/stub"
touch "$WORK/stub/present-$(pkey "$IMG")"
out="$(env PATH="$WORK/bin:$PATH" STUB_DIR="$WORK/stub" "$SCRIPT" "$IMG" 2>&1)"
expect_eq "a tag-only image keeps the old behaviour (reused as present)" 0 "$(cat "$WORK/stub/pulls" 2>/dev/null || echo 0)"
PECR="public.ecr.aws/docker/library/postgres:16-alpine@$D1"
run 0 "$DL" env STUB_FAIL_PREFIX="public.ecr.aws/" DOCKER_PULL_ATTEMPTS=1 "$SCRIPT" "$PECR"
expect_eq "pinned: no mirror fallback (a retag would not carry the digest), exit 1" "1 1" "$rc $pulls"
expect_has "  and says so" "pinned by digest, no mirror fallback" "$out"

printf '\n%d passed, %d failed\n' "$pass" "$failn"
[ "$failn" -eq 0 ]
