#!/usr/bin/env bash
# Pin every third-party image of the self-hosting kit by digest (audit 2026-12-12 OPS-03).
#
#   ./scripts/pin-image-digests.sh --check    # no network: fails on a tag-only image not listed in
#                                             # image-digests.pending, or on a stale line in that file
#   ./scripts/pin-image-digests.sh --list     # print "file:line<TAB>reference" of every third-party image
#   ./scripts/pin-image-digests.sh --write    # needs network: resolve each tag-only image and write it as
#                                             # name:tag@sha256:<digest>, then drop it from image-digests.pending
#   ./scripts/pin-image-digests.sh --refresh  # needs network: like --write, and re-resolve the pinned ones
#                                             # (a rebuilt tag, e.g. a new patch of postgres:16-alpine)
#
# Scanned: docker-compose.prod.yml, docker-compose.frontend.yml, tests/compose.test.yml and the
# backend, frontend and keycloak Dockerfiles ("image:", "*_IMAGE" defaults and build args, literal
# "FROM" lines and "# syntax=" frontends), and what CI runs (paths from the repository root): every
# .github/workflows/*.yml (service "image:", "container:", "docker://" steps, "*_IMAGE:" env such as
# the BuildKit image of the release builder) and the CI scripts that start containers
# (scripts/ci/keycloak-flow.sh, registration-stack.sh: "*_IMAGE=" assignments). Our own images
# (":local", or built from a ${...} name) are not third-party and are skipped.
#
# The digest is the one of the multi-arch index (what `docker pull name:tag` resolves), so the same
# line works on amd64 and arm64. Resolver, first found: PIN_RESOLVE_CMD (a command that takes the
# reference and prints sha256:...), crane, `docker buildx imagetools`, skopeo.
# The tag stays next to the digest for readers and Dependabot; Docker pulls by the digest.
# Review the diff (git diff deploy/selfhost) and commit it; nothing is deployed by this script.
set -euo pipefail

ROOT="${PIN_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
PENDING="$ROOT/image-digests.pending"
FILES=(docker-compose.prod.yml docker-compose.frontend.yml tests/compose.test.yml backend/Dockerfile frontend/Dockerfile keycloak/Dockerfile)
# CI files, relative to the repository root. Only files listed here are rewritten by --write: a test
# fixture that merely mentions an image (scripts/ci/docker-pull-retry.test.sh) must stay as it is.
REPO_ROOT="${PIN_REPO_ROOT:-$(cd "$ROOT/../.." && pwd)}"
CI_SCRIPTS=(scripts/ci/keycloak-flow.sh scripts/ci/registration-stack.sh)
ci_files() {
  local f
  for f in "$REPO_ROOT"/.github/workflows/*.yml; do [ -f "$f" ] && printf '%s\n' "${f#"$REPO_ROOT"/}"; done
  printf '%s\n' "${CI_SCRIPTS[@]}"
}
# Every scanned file as "<base dir><TAB><relative path>".
all_files() {
  local f
  for f in "${FILES[@]}"; do printf '%s\t%s\n' "$ROOT" "$f"; done
  while IFS= read -r f; do printf '%s\t%s\n' "$REPO_ROOT" "$f"; done < <(ci_files)
}

die() { printf 'pin-image-digests: %s\n' "$*" >&2; exit 1; }

MODE=""
case "${1:-}" in
  --check|--list|--write|--refresh) MODE="${1#--}" ;;
  -h|--help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) die "usage: $0 --check | --list | --write | --refresh (see --help)" ;;
esac
command -v python3 >/dev/null || die "python3 is required"

# file:line<TAB>reference for every third-party image in the scanned files.
list_refs() {
  local base f
  while IFS=$'\t' read -r base f; do
    [ -f "$base/$f" ] || die "missing $base/$f"
    python3 -I - "$base" "$f" <<'PY'
import re, sys
root, rel = sys.argv[1], sys.argv[2]
stages = set()
def value(v):
    v = v.strip().strip('"').strip("'")
    m = re.fullmatch(r'\$\{[A-Z0-9_]+:?-(.*)\}', v)   # ${NAME:-default} -> default
    return m.group(1) if m else v
for n, line in enumerate(open(f"{root}/{rel}", encoding="utf-8"), 1):
    s = line.rstrip("\n")
    ref = None
    if (m := re.match(r'#\s*syntax\s*=\s*(\S+)', s)):
        ref = m.group(1)
    elif (m := re.match(r'\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?', s, re.I)):
        if m.group(2):
            stages.add(m.group(2).lower())
        ref = m.group(1)
        if ref.lower() in stages or ref == "scratch":
            ref = None
    elif (m := re.match(r'\s*ARG\s+[A-Z0-9_]*IMAGE=(\S+)', s)):
        ref = m.group(1)
    elif (m := re.match(r'\s*(?:image|container|[A-Z0-9_]*_IMAGE)\s*:\s*(\S.*?)\s*(?:#.*)?$', s)):
        ref = value(m.group(1))
    elif (m := re.match(r'\s*(?:-\s+)?uses\s*:\s*docker://(\S+)', s)):
        ref = m.group(1)
    elif (m := re.match(r'\s*(?:export\s+|readonly\s+|local\s+)?[A-Z0-9_]*_IMAGE=(\S+?)\s*(?:#.*)?$', s)):
        ref = value(m.group(1))
    if not ref:
        continue
    if "${" in ref or ref.endswith(":local"):
        continue   # our own image, built here
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._/:@-]*', ref):
        continue   # not an image reference (a mapping, an expression, a quoted sentence)
    print(f"{rel}:{n}\t{ref}")
PY
  done < <(all_files)
}

pinned() { [[ "$1" =~ @sha256:[0-9a-f]{64}$ ]]; }

# Lines of image-digests.pending: one tag-only reference each; "#" comments and blank lines ignored.
pending_refs() {
  [ -f "$PENDING" ] || return 0
  sed -e 's/#.*//' -e 's/[[:space:]]*$//' -e '/^$/d' "$PENDING" | sort -u
}

resolve() { # ref -> sha256:<64 hex>
  local ref="$1" out=""
  if [ -n "${PIN_RESOLVE_CMD:-}" ]; then
    out="$("$PIN_RESOLVE_CMD" "$ref")" || return 1
  elif command -v crane >/dev/null; then
    out="$(crane digest "$ref")" || return 1
  elif command -v docker >/dev/null && docker buildx version >/dev/null 2>&1; then
    out="$(docker buildx imagetools inspect "$ref" --format '{{json .Manifest}}' \
      | python3 -I -c 'import json,sys; print(json.load(sys.stdin)["digest"])')" || return 1
  elif command -v skopeo >/dev/null; then
    out="sha256:$(skopeo inspect --raw "docker://$ref" | sha256sum | cut -d' ' -f1)" || return 1
  else
    die "no resolver: install crane, docker buildx or skopeo, or set PIN_RESOLVE_CMD"
  fi
  out="$(printf '%s' "$out" | tr -d '[:space:]')"
  [[ "$out" =~ ^sha256:[0-9a-f]{64}$ ]] || { printf 'pin-image-digests: %s resolved to "%s", not a sha256 digest\n' "$ref" "$out" >&2; return 1; }
  printf '%s\n' "$out"
}

case "$MODE" in
  list)
    list_refs ;;

  check)
    refs="$(list_refs)"
    want="$(pending_refs)"
    bad=0
    while IFS=$'\t' read -r where ref; do
      [ -n "$ref" ] || continue
      pinned "$ref" && continue
      if ! grep -qxF -- "$ref" <<<"$want"; then
        printf 'tag only, not pinned by digest: %s (%s). Run ./scripts/pin-image-digests.sh --write\n' "$ref" "$where" >&2
        bad=1
      fi
    done <<<"$refs"
    tag_only="$(cut -f2 <<<"$refs" | while read -r r; do [ -z "$r" ] || pinned "$r" || printf '%s\n' "$r"; done | sort -u)"
    while read -r p; do
      [ -n "$p" ] || continue
      grep -qxF -- "$p" <<<"$tag_only" || { printf 'stale line in image-digests.pending: %s (no tag-only reference left)\n' "$p" >&2; bad=1; }
    done <<<"$want"
    [ "$bad" = 0 ] || exit 1
    n_pending="$(grep -c . <<<"$want" || true)"
    if [ "$n_pending" -gt 0 ]; then
      printf 'ok: every third-party image is pinned by digest or listed in image-digests.pending (%s pending; the owner runs --write)\n' "$n_pending"
    else
      printf 'ok: every third-party image is pinned by digest\n'
    fi ;;

  write|refresh)
    refs="$(list_refs | cut -f2 | sort -u)"
    declare -A NEW=()
    while read -r ref; do
      [ -n "$ref" ] || continue
      if pinned "$ref"; then
        [ "$MODE" = refresh ] || continue
        base="${ref%@sha256:*}"
      else
        base="$ref"
      fi
      digest="$(resolve "$base")" || die "could not resolve $base (nothing was written)"
      NEW["$ref"]="$base@$digest"
      printf '%s -> %s\n' "$ref" "$base@$digest"
    done <<<"$refs"
    # Every reference resolved: only now touch the files (all or nothing).
    while IFS=$'\t' read -r base f; do
      for old in "${!NEW[@]}"; do
        [ "$old" != "${NEW[$old]}" ] || continue
        python3 -I - "$base/$f" "$old" "${NEW[$old]}" <<'PY'
import re, sys
path, old, new = sys.argv[1:4]
src = open(path, encoding="utf-8").read()
# Replace the reference only where it is not already followed by a digest.
out = re.sub(re.escape(old) + r'(?!@sha256:|[A-Za-z0-9._-])', lambda _m: new, src)
if out != src:
    open(path, "w", encoding="utf-8").write(out)
PY
      done
    done < <(all_files)
    if [ -f "$PENDING" ]; then
      # Keep the header comments, drop every reference line (they are pinned now).
      grep -E '^[[:space:]]*(#|$)' "$PENDING" > "$PENDING.tmp" || true
      mv "$PENDING.tmp" "$PENDING"
    fi
    "$0" --check ;;
esac
