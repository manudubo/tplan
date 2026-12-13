#!/usr/bin/env bash
# Pull model: this host fetches the latest release built on GitHub and deploys it itself, so no CI
# runner has to live on the production host (audit 2026-12-12 OPS-01, OPS-03;
# docs/security/pull-deploy-sin-runner.md).
#
#   ./scripts/pull-release.sh            # deploy the latest release if it is new (what the timer runs)
#   ./scripts/pull-release.sh --check    # fetch and validate the latest release; changes nothing
#   ./scripts/pull-release.sh --dry-run  # print what would run
#
# OFF unless .env sets RELEASE_PULL_ENABLED=true (then it also needs RELEASE_IMAGE_PREFIX and
# RELEASE_VERIFY_ATTESTATION=true with RELEASE_ATTESTATION_REPO, see deploy-release.sh).
#
# Source: the release pointer that .github/workflows/release-images.yml pushes last, after every image and
# its attestation: ghcr.io/<owner>/travelmap-release:main (RELEASE_IMAGE_PREFIX + "release"), a tiny public
# image whose labels tplan.release.<KEY> carry the release manifest. Read-only and without secrets: an
# anonymous GHCR pull token, the manifest and the config blob, each checked against its sha256 digest.
# The labels become a manifest file that deploy-release.sh reads as DATA with all its checks (prefix,
# @sha256, commit on main and not older than the checkout, frontend settings) plus `gh attestation
# verify` of each image before anything is pulled. Then the same path as a manifest from the runner.
#
# State in RELEASE_STATE_DIR (default deploy/selfhost/state/release): pull/last-digest (the pointer
# deployed last; the same digest is not deployed twice), pull/failed-digest (a pointer that failed is
# not retried every tick; delete the file to retry), pull/done and pull/failed (the manifests).
set -euo pipefail
# shellcheck source=SCRIPTDIR/lib/common.sh
. "$(dirname "$0")/lib/common.sh"

MODE=deploy
while [ $# -gt 0 ]; do
  case "$1" in
    --check) MODE=check; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument '$1' (see --help)" ;;
  esac
done

load_config
ENABLED="${RELEASE_PULL_ENABLED:-false}"
case "$ENABLED" in true|false) ;; *) die "RELEASE_PULL_ENABLED must be true or false (got '$ENABLED')" ;; esac
if [ "$ENABLED" != true ]; then
  say "Pull releases are off (RELEASE_PULL_ENABLED is not true in .env). Nothing to do."
  exit 0
fi
PREFIX="${RELEASE_IMAGE_PREFIX:-}"
[[ "$PREFIX" =~ ^ghcr\.io/([a-z0-9._-]+)/([a-z0-9._-]+-)$ ]] \
  || die "RELEASE_PULL_ENABLED=true needs RELEASE_IMAGE_PREFIX=ghcr.io/<owner>/travelmap- (got '$PREFIX')"
REPO_PATH="${BASH_REMATCH[1]}/${BASH_REMATCH[2]}release"   # <owner>/travelmap-release
TAG="${RELEASE_PULL_TAG:-main}"
[[ "$TAG" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$ ]] || die "RELEASE_PULL_TAG '$TAG' is not a tag"
# Without a runner, the attestation is what ties an image to this repository's workflow: required here.
[ "${RELEASE_VERIFY_ATTESTATION:-false}" = true ] \
  || die "RELEASE_PULL_ENABLED=true needs RELEASE_VERIFY_ATTESTATION=true and RELEASE_ATTESTATION_REPO (runbook)"
REGISTRY="${RELEASE_PULL_REGISTRY:-https://ghcr.io}"   # tests only; GHCR in production
[[ "$REGISTRY" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || die "RELEASE_PULL_REGISTRY must be https://<host>"
DEPLOY="${RELEASE_PULL_DEPLOY_CMD:-$SELFHOST_DIR/scripts/deploy-release.sh}"
STATE_DIR="${RELEASE_STATE_DIR:-$SELFHOST_DIR/state/release}"
PULL_DIR="$STATE_DIR/pull"
mkdir -p "$PULL_DIR/done" "$PULL_DIR/failed" "$PULL_DIR/work"
chmod 0750 "$PULL_DIR" "$PULL_DIR/work"

# One run at a time (the timer, a manual run, the spool unit if both are on by mistake).
exec 9>"$PULL_DIR/lock"
flock -n 9 || { say "Another pull-release.sh is running; skipping this tick."; exit 0; }

WORK="$(mktemp -d "$PULL_DIR/work/run.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
CURL=(curl -fsS --proto '=https' --max-time 30 --retry 2 --max-filesize 1048576)

step "Reading the release pointer $REPO_PATH:$TAG"
token="$("${CURL[@]}" "$REGISTRY/token?scope=repository:$REPO_PATH:pull&service=ghcr.io" \
  | python3 -I -c 'import json,re,sys; t=json.load(sys.stdin).get("token",""); print(t if re.fullmatch(r"[A-Za-z0-9._~+/=-]{1,4096}", t) else "")')" \
  || die "could not get an anonymous pull token for $REPO_PATH (is the package public? runbook step 2)"
[ -n "$token" ] || die "the registry returned no usable pull token for $REPO_PATH"
# The token goes to curl through a header file, never on the command line.
umask 077
printf 'Authorization: Bearer %s\n' "$token" > "$WORK/auth"
unset token

"${CURL[@]}" -H @"$WORK/auth" -D "$WORK/manifest.headers" -o "$WORK/manifest.json" \
  -H 'Accept: application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json' \
  "$REGISTRY/v2/$REPO_PATH/manifests/$TAG" || die "could not read $REPO_PATH:$TAG"
digest="$(tr -d '\r' < "$WORK/manifest.headers" | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: *//p' | tail -n 1)"
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "$REPO_PATH:$TAG: the registry sent no content digest"
[ "sha256:$(sha256sum "$WORK/manifest.json" | cut -d' ' -f1)" = "$digest" ] \
  || die "$REPO_PATH:$TAG: the manifest does not match its digest $digest"

config="$(python3 -I - "$WORK/manifest.json" <<'PY'
import json, re, sys
m = json.load(open(sys.argv[1]))
ok = ("application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json")
if m.get("mediaType", ok[0]) not in ok or "manifests" in m:
    sys.exit("not a single image manifest")
d = m.get("config", {}).get("digest", "")
if not re.fullmatch(r"sha256:[0-9a-f]{64}", d):
    sys.exit("no config digest")
print(d)
PY
)" || die "$REPO_PATH:$TAG is not a release pointer image"
"${CURL[@]}" -L -H @"$WORK/auth" -o "$WORK/config.json" "$REGISTRY/v2/$REPO_PATH/blobs/$config" \
  || die "could not read the config of $REPO_PATH@$digest"
[ "sha256:$(sha256sum "$WORK/config.json" | cut -d' ' -f1)" = "$config" ] \
  || die "$REPO_PATH@$digest: the config blob does not match its digest"

# Labels -> KEY=VALUE lines, known keys only. deploy-release.sh checks every value again.
python3 -I - "$WORK/config.json" > "$WORK/release.env" <<'PY' || die "$REPO_PATH@$digest: the release labels are incomplete or malformed"
import json, re, sys
labels = (json.load(open(sys.argv[1])).get("config") or {}).get("Labels") or {}
keys = ["RELEASE_COMMIT", "BACKEND_IMAGE", "BACKEND_TOOLS_IMAGE", "KEYCLOAK_IMAGE", "PROXY_IMAGE", "FRONTEND_BUILD_ARGS"]
for k in keys:
    v = labels.get("tplan.release." + k)
    if v is None or not re.fullmatch(r"[^\s\"'`$]*", v):
        sys.exit(f"label tplan.release.{k} missing or malformed")
    print(f"{k}={v}")
PY
commit="$(sed -n 's/^RELEASE_COMMIT=//p' "$WORK/release.env")"
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "$REPO_PATH@$digest: RELEASE_COMMIT '$commit' is not a full commit hash"
ok "Release pointer $digest: commit ${commit:0:12}"

last="$(cat "$PULL_DIR/last-digest" 2>/dev/null || true)"
failed="$(cat "$PULL_DIR/failed-digest" 2>/dev/null || true)"
if [ "$MODE" = deploy ] && [ "$digest" = "$last" ]; then
  say "No new release (${commit:0:12} is the one deployed last)."; exit 0
fi
if [ "$MODE" = deploy ] && [ "$digest" = "$failed" ]; then
  warn "Release ${commit:0:12} ($digest) failed before; not retrying it. To retry: rm $PULL_DIR/failed-digest"
  exit 0
fi

step "Fetching main, so the release commit can be checked against it"
run git -C "$REPO_DIR" fetch --quiet origin main

manifest="$PULL_DIR/work/release-$commit.env"
umask 027
cp -f "$WORK/release.env" "$manifest"
if [ "$MODE" = check ]; then
  rc=0; "$DEPLOY" --validate "$manifest" || rc=$?
  rm -f "$manifest"; exit "$rc"
fi
if [ "$DRY_RUN" = 1 ]; then
  rc=0; "$DEPLOY" --dry-run "$manifest" || rc=$?
  rm -f "$manifest"; exit "$rc"
fi
if "$DEPLOY" "$manifest"; then
  mv -f "$manifest" "$PULL_DIR/done/"
  printf '%s\n' "$digest" > "$PULL_DIR/last-digest.tmp" && mv -f "$PULL_DIR/last-digest.tmp" "$PULL_DIR/last-digest"
  rm -f "$PULL_DIR/failed-digest"
  ok "Release ${commit:0:12} deployed from $REPO_PATH@$digest"
else
  mv -f "$manifest" "$PULL_DIR/failed/"
  printf '%s\n' "$digest" > "$PULL_DIR/failed-digest"
  die "release ${commit:0:12} failed; kept in $PULL_DIR/failed (journalctl -u travelmap-pull-release.service). Back: ./scripts/deploy-release.sh --rollback"
fi
