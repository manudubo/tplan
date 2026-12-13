#!/usr/bin/env bash
# Deploy a release built on GitHub: pull its images by digest, check them, restart
# (audit 2026-12-12 OPS-01, OPS-03; docs/security/ops-03-runners-efimeros.md).
#
#   ./scripts/deploy-release.sh <manifest>      # deploy one release-<commit>.env
#   ./scripts/deploy-release.sh --spool         # the newest manifest in RELEASE_SPOOL_DIR (what
#                                               # travelmap-release.path runs); older ones are skipped
#   ./scripts/deploy-release.sh --validate <m>  # only check a manifest; changes nothing
#   ./scripts/deploy-release.sh --rollback      # the previously deployed release's images again
#   ./scripts/deploy-release.sh --dry-run ...   # print what would run
#
# The manifest is written by the deploy job of .github/workflows/release-images.yml on this host
# (runner user, no Docker, no .env). It is DATA, never sourced. It is refused unless:
#   - every image is RELEASE_IMAGE_PREFIX (from .env, e.g. ghcr.io/<owner>/travelmap-) + one of
#     backend, backend-tools, keycloak, proxy, pinned @sha256:<64 hex>;
#   - the commit is on main (RELEASE_MAIN_REF, default origin/main) and not older than the checkout
#     (no silent downgrade; --rollback is the owner's explicit way back);
#   - with FRONTEND_MODE=selfhost, the proxy was built with the same frontend settings this .env
#     gives (scripts/frontend-build-args.sh on both sides).
# With RELEASE_VERIFY_ATTESTATION=true (off by default; runbook step 7) each image's GitHub build
# provenance attestation is checked with `gh attestation verify` BEFORE anything is pulled: signed by
# .github/workflows/release-images.yml of RELEASE_ATTESTATION_REPO (owner/repo) on a GitHub-hosted
# runner. Any failure stops the release. RELEASE_ATTESTATION_SOURCE=oci (default) reads the
# attestation from GHCR next to the image; =api reads it from GitHub's attestation API instead.
# Then: backup -> checkout fast-forwarded to the release commit (compose, Caddy and scripts match the
# images) -> docker compose pull by digest -> each image's RepoDigest and revision label checked ->
# deploy.sh --no-build (migrations, restart) -> smoke test (fatal, like update.sh).
# Nothing is ever built here in this mode. ./scripts/deploy.sh without these variables builds locally
# as before (the classic path, also the fallback).
set -euo pipefail
# shellcheck source=SCRIPTDIR/lib/common.sh
. "$(dirname "$0")/lib/common.sh"

MODE=file MANIFEST=""
while [ $# -gt 0 ]; do
  case "$1" in
    --spool) MODE=spool; shift ;;
    --validate) MODE=validate; MANIFEST="${2:-}"; shift 2 || die "--validate needs a manifest" ;;
    --rollback) MODE=rollback; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown argument '$1' (see --help)" ;;
    *) MANIFEST="$1"; shift ;;
  esac
done

load_config
extra=()
[ "$DRY_RUN" = 1 ] && extra+=(--dry-run)
STATE_DIR="${RELEASE_STATE_DIR:-$SELFHOST_DIR/state/release}"
SPOOL_DIR="${RELEASE_SPOOL_DIR:-/var/lib/travelmap-release/incoming}"
MAIN_REF="${RELEASE_MAIN_REF:-origin/main}"
PREFIX="${RELEASE_IMAGE_PREFIX:-}"
[ -n "$PREFIX" ] || die "RELEASE_IMAGE_PREFIX is not set in .env (e.g. ghcr.io/<owner>/travelmap-). Releases are off until it is."
[[ "$PREFIX" =~ ^ghcr\.io/[a-z0-9._-]+/[a-z0-9._-]+-$ ]] || die "RELEASE_IMAGE_PREFIX '$PREFIX' is not ghcr.io/<owner>/<name>-"

VERIFY_ATT="${RELEASE_VERIFY_ATTESTATION:-false}"
case "$VERIFY_ATT" in true|false) ;; *) die "RELEASE_VERIFY_ATTESTATION must be true or false (got '$VERIFY_ATT')" ;; esac
ATT_REPO="${RELEASE_ATTESTATION_REPO:-}" ATT_SOURCE="${RELEASE_ATTESTATION_SOURCE:-oci}"
if [ "$VERIFY_ATT" = true ]; then
  [[ "$ATT_REPO" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] \
    || die "RELEASE_VERIFY_ATTESTATION=true needs RELEASE_ATTESTATION_REPO=<owner>/<repo> (got '$ATT_REPO')"
  # The images and the attestation must belong to the same GitHub owner (GHCR lower-cases it).
  att_owner="$(lc "${ATT_REPO%%/*}")" prefix_owner="${PREFIX#ghcr.io/}"; prefix_owner="${prefix_owner%%/*}"
  [ "$att_owner" = "$prefix_owner" ] || die "RELEASE_ATTESTATION_REPO owner '$att_owner' is not the owner of RELEASE_IMAGE_PREFIX '$prefix_owner'"
  case "$ATT_SOURCE" in oci|api) ;; *) die "RELEASE_ATTESTATION_SOURCE must be oci or api (got '$ATT_SOURCE')" ;; esac
  command -v gh >/dev/null 2>&1 || die "RELEASE_VERIFY_ATTESTATION=true needs the GitHub CLI (gh) on this host (runbook step 7)"
fi

declare -A M=()
# Strict reader: KEY=VALUE lines, known keys only, each once, values without spaces or quotes.
read_manifest() { # <file>
  local file="$1" line key value
  M=()
  if [ ! -f "$file" ] || [ -L "$file" ]; then die "manifest $file is missing or a symlink"; fi
  [ "$(wc -c < "$file")" -le 8192 ] || die "manifest $file is too large"
  while IFS= read -r line || [ -n "$line" ]; do
    [ -n "$line" ] || continue
    [[ "$line" =~ ^([A-Z_]+)=([^[:space:]\"\'\`\$]*)$ ]] || die "manifest $file: unexpected line: ${line:0:80}"
    key="${BASH_REMATCH[1]}"; value="${BASH_REMATCH[2]}"
    case "$key" in RELEASE_COMMIT|BACKEND_IMAGE|BACKEND_TOOLS_IMAGE|KEYCLOAK_IMAGE|PROXY_IMAGE|FRONTEND_BUILD_ARGS) ;;
      *) die "manifest $file: unknown key $key" ;; esac
    [ -z "${M[$key]+x}" ] || die "manifest $file: $key given twice"
    M[$key]="$value"
  done < "$file"
}

validate() { # checks M; dies with the reason
  local key want commit="${M[RELEASE_COMMIT]:-}"
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "RELEASE_COMMIT '$commit' is not a full commit hash"
  for key in BACKEND_IMAGE:backend BACKEND_TOOLS_IMAGE:backend-tools KEYCLOAK_IMAGE:keycloak PROXY_IMAGE:proxy; do
    want="${PREFIX}${key#*:}"
    [[ "${M[${key%%:*}]:-}" =~ ^${want//./\\.}@sha256:[0-9a-f]{64}$ ]] \
      || die "${key%%:*} '${M[${key%%:*}]:-}' is not $want@sha256:<digest>"
  done
  git -C "$REPO_DIR" cat-file -e "$commit^{commit}" 2>/dev/null || die "commit $commit is not in this checkout (git fetch first)"
  git -C "$REPO_DIR" merge-base --is-ancestor "$commit" "$MAIN_REF" 2>/dev/null || die "commit $commit is not on $MAIN_REF"
  if [ "$MODE" != rollback ]; then
    git -C "$REPO_DIR" merge-base --is-ancestor HEAD "$commit" 2>/dev/null \
      || die "commit $commit is older than (or not after) the checkout $(git -C "$REPO_DIR" rev-parse --short HEAD); use --rollback to go back on purpose"
  fi
  if [ "$FRONTEND_MODE" = selfhost ]; then
    local here
    here="$("$SELFHOST_DIR/scripts/frontend-build-args.sh" | paste -sd ';' -)"
    if [ "$here" != "${M[FRONTEND_BUILD_ARGS]:-}" ]; then
      fail "the release frontend was built with other settings than this .env gives:"
      diff <(tr ';' '\n' <<<"${M[FRONTEND_BUILD_ARGS]:-}") <(tr ';' '\n' <<<"$here") | sed -n 's/^[<>] /  /p' >&2 || true
      die "set the repository variable RELEASE_FRONTEND_ENV to this server's values (runbook), or deploy with ./scripts/update.sh"
    fi
  fi
  ok "Release ${commit:0:12}: images from $PREFIX*, pinned by digest, on $MAIN_REF"
}

verify_image() { # <ref> <commit>: RepoDigest and revision label
  local ref="$1" commit="$2" d found=0 label
  while IFS= read -r d; do [ "${d##*@}" = "${ref##*@}" ] && found=1; done \
    < <(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$ref" 2>/dev/null)
  [ "$found" = 1 ] || die "$ref: no local RepoDigest matches the pinned digest"
  label="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$ref" 2>/dev/null || true)"
  [ "$label" = "$commit" ] || die "$ref: revision label '$label' is not the release commit $commit"
}

verify_attestation() { # <ref>: build provenance signed by release-images.yml of ATT_REPO, GitHub-hosted
  local ref="$1" args
  args=(attestation verify "oci://$ref" --repo "$ATT_REPO"
    --signer-workflow "$ATT_REPO/.github/workflows/release-images.yml"
    --predicate-type https://slsa.dev/provenance/v1 --deny-self-hosted-runners)
  [ "$ATT_SOURCE" = api ] || args+=(--bundle-from-oci)
  if [ "$DRY_RUN" = 1 ]; then run gh "${args[@]}"; return 0; fi
  gh "${args[@]}" >/dev/null 2>&1 || {
    fail "gh ${args[*]}"
    die "$ref: no valid build provenance attestation from $ATT_REPO release-images.yml; nothing was pulled"
  }
}

deploy_manifest() { # <file>
  local file="$1" commit services=(backend migrate keycloak)
  read_manifest "$file"
  validate
  if [ "$VERIFY_ATT" = true ]; then
    step "Verifying the build provenance attestations (before anything is pulled or changed)"
    verify_attestation "${M[BACKEND_IMAGE]}"; verify_attestation "${M[BACKEND_TOOLS_IMAGE]}"; verify_attestation "${M[KEYCLOAK_IMAGE]}"
    [ "$FRONTEND_MODE" != selfhost ] || verify_attestation "${M[PROXY_IMAGE]}"
    [ "$DRY_RUN" = 1 ] || ok "Each image has build provenance from $ATT_REPO release-images.yml on a GitHub-hosted runner"
  fi

  [ "$MODE" != validate ] || exit 0
  commit="${M[RELEASE_COMMIT]}"

  step "Backup before the release"
  "$SELFHOST_DIR/scripts/backup.sh" "${extra[@]}"

  step "Checkout at the release commit"
  [ -z "$(git -C "$REPO_DIR" status --porcelain --untracked-files=no)" ] \
    || die "The checkout has local changes (git -C $REPO_DIR status). Commit or revert them first."
  if [ "$MODE" = rollback ]; then
    warn "Rollback: images of ${commit:0:12}; the checkout (compose, Caddy, scripts) stays at $(git -C "$REPO_DIR" rev-parse --short HEAD). Migrations never go back."
  else
    run git -C "$REPO_DIR" merge --ff-only --quiet "$commit"
  fi

  step "Pulling the release images by digest"
  export BACKEND_IMAGE="${M[BACKEND_IMAGE]}" BACKEND_TOOLS_IMAGE="${M[BACKEND_TOOLS_IMAGE]}" KEYCLOAK_IMAGE="${M[KEYCLOAK_IMAGE]}"
  export APP_COMMIT="$commit"
  if [ "$FRONTEND_MODE" = selfhost ]; then export PROXY_IMAGE="${M[PROXY_IMAGE]}"; services+=(proxy); fi
  # The migrate service is in the tools profile; keep the profiles this mode already uses (local-proxy).
  COMPOSE_PROFILES="${COMPOSE_PROFILES:+$COMPOSE_PROFILES,}tools" run compose pull "${services[@]}"
  if [ "$DRY_RUN" != 1 ]; then
    verify_image "$BACKEND_IMAGE" "$commit"; verify_image "$BACKEND_TOOLS_IMAGE" "$commit"; verify_image "$KEYCLOAK_IMAGE" "$commit"
    [ "$FRONTEND_MODE" != selfhost ] || verify_image "$PROXY_IMAGE" "$commit"
    ok "Each image matches its digest and carries revision ${commit:0:12}"
  fi

  "$SELFHOST_DIR/scripts/deploy.sh" --no-build --no-smoke "${extra[@]}"

  if [ "$DRY_RUN" = 1 ]; then say "[dry-run] would record the release and run ./scripts/smoke.sh"; return 0; fi
  mkdir -p "$STATE_DIR"
  if [ "$MODE" != rollback ] && [ -f "$STATE_DIR/current.env" ]; then cp -f "$STATE_DIR/current.env" "$STATE_DIR/previous.env"; fi
  cp -f "$file" "$STATE_DIR/current.env.tmp" && mv -f "$STATE_DIR/current.env.tmp" "$STATE_DIR/current.env"
  ok "Release ${commit:0:12} recorded in $STATE_DIR/current.env"
  step "Smoke test of the live site"
  "$SELFHOST_DIR/scripts/smoke.sh" || die "Smoke test failed after the release. Back: ./scripts/deploy-release.sh --rollback"
}

case "$MODE" in
  validate) [ -n "$MANIFEST" ] || die "--validate needs a manifest"; deploy_manifest "$MANIFEST" ;;
  file) [ -n "$MANIFEST" ] || die "usage: $0 <manifest> | --spool | --validate <manifest> | --rollback"; deploy_manifest "$MANIFEST" ;;
  rollback)
    [ -f "$STATE_DIR/previous.env" ] || die "no previous release recorded in $STATE_DIR"
    deploy_manifest "$STATE_DIR/previous.env" ;;
  spool)
    [ -d "$SPOOL_DIR" ] || die "release spool $SPOOL_DIR does not exist (runbook step 4)"
    newest="$(find "$SPOOL_DIR" -maxdepth 1 -type f -name 'release-*.env' -printf '%T@ %p\n' | sort -n | tail -n 1 | cut -d' ' -f2-)"
    [ -n "$newest" ] || { say "No release waiting in $SPOOL_DIR."; exit 0; }
    if [ "$DRY_RUN" = 1 ]; then deploy_manifest "$newest"; exit 0; fi
    mkdir -p "$STATE_DIR/done" "$STATE_DIR/failed"
    # Older manifests than the newest are superseded: keep them for the record, deploy only the last.
    find "$SPOOL_DIR" -maxdepth 1 -type f -name 'release-*.env' ! -path "$newest" -exec mv -f {} "$STATE_DIR/done/" \;
    if ( deploy_manifest "$newest" ); then
      mv -f "$newest" "$STATE_DIR/done/"
    else
      mv -f "$newest" "$STATE_DIR/failed/"
      die "release $(basename "$newest") failed; kept in $STATE_DIR/failed (journalctl -u travelmap-release.service)"
    fi ;;
esac
