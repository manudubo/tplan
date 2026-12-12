#!/usr/bin/env bash
# Pull container images for CI with retries, so a registry rate limit or a network blip
# ("toomanyrequests: Rate exceeded", docker exit 125) does not fail a whole job.
#
#   scripts/ci/docker-pull-retry.sh IMAGE...
#
# For each image, in order:
#   1. already present locally            -> nothing to do;
#   2. tarball in $DOCKER_IMAGE_CACHE_DIR -> docker load (a restored actions/cache entry);
#   3. docker pull, retried with exponential backoff, then saved to the cache dir.
# An image pinned by digest (name:tag@sha256:...) counts as present, in 1 and 2, only when one of
# its local RepoDigests is that digest (audit 2026-12-12 OPS-03): a job that retagged something
# else under the same name on a persistent runner is pulled over, not reused. Pinned images
# skip the mirror fallback (a retag from a mirror would not carry the pinned digest).
# Callers then start the image with `docker run --pull never`, so no hidden second pull
# happens (and gets rate-limited) at first use.
#
# Only rate-limit and network failures are retried. Anything else (manifest unknown, not
# found, unauthorized, denied, bad reference, ...) fails at once: retrying cannot fix it.
# Every failed attempt prints docker's own message, so the reason is in the job log.
#
#   DOCKER_PULL_ATTEMPTS      total attempts per image (default 5)
#   DOCKER_PULL_DELAYS        seconds to wait after attempt 1, 2, ... (default "5 15 45 90";
#                             the last value repeats if there are more attempts than values)
#   DOCKER_MIRROR_ATTEMPTS    attempts per mirror once the primary registry kept rate-limiting (default 2)
#   DOCKER_IMAGE_CACHE_DIR    optional directory of `docker save` tarballs, one per image
#
# After the primary registry exhausts its attempts on a rate limit, Docker Official Images
# are also tried through mirror.gcr.io and Docker Hub (then retagged to the requested name).
set -uo pipefail

ATTEMPTS="${DOCKER_PULL_ATTEMPTS:-5}"
read -r -a DELAYS <<< "${DOCKER_PULL_DELAYS:-5 15 45 90}"
CACHE_DIR="${DOCKER_IMAGE_CACHE_DIR:-}"
MIRROR_ATTEMPTS="${DOCKER_MIRROR_ATTEMPTS:-2}"

# Transient: worth another try. Checked before the fatal list because registries mix
# the words ("denied: ... rate limit").
RETRYABLE='toomanyrequests|rate exceeded|rate limit|too many requests|status:? ?429|timeout|timed out|deadline exceeded|connection reset|connection refused|unexpected eof|eof$|tls handshake|temporary failure|try again|no such host|network is unreachable|service unavailable|bad gateway|gateway time-?out|internal server error|http status:? ?50[0-9]'
FATAL='manifest unknown|not found|unauthorized|authentication required|denied|invalid reference|no matching manifest|repository does not exist|name unknown'

log() { printf 'docker-pull-retry: %s\n' "$*" >&2; }

cache_file() { # <image> -> tarball path
  printf '%s/%s.tar' "$CACHE_DIR" "$(printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_')"
}

# Same image on registries with their own rate limits, tried only after the primary
# registry kept rate-limiting us (a shared runner IP can exhaust public.ecr.aws's data
# quota: "toomanyrequests: Data limit exceeded"). Docker Official Images only; others none.
mirrors_for() { # <image> -> one mirror reference per line
  local name=""
  case "$1" in
    public.ecr.aws/docker/library/*) name="${1#public.ecr.aws/docker/library/}" ;;
    docker.io/library/*) name="${1#docker.io/library/}" ;;
    */*) return 0 ;;
    *) name="$1" ;;
  esac
  [ -n "$name" ] || return 0
  printf 'mirror.gcr.io/library/%s\n' "$name"
  [ "${1#docker.io/}" != "$1" ] || printf 'docker.io/library/%s\n' "$name"
}

# Pull one reference with retries. Returns 0 on success, 1 when a rate-limit or network
# error survived every attempt (a mirror may still work), 2 for an error retrying cannot fix.
try_pull() { # <reference> <attempts>
  local ref="$1" max="$2" attempt=1 out delay lower
  while :; do
    if out="$(docker pull "$ref" 2>&1)"; then
      log "$ref pulled (attempt $attempt)"
      return 0
    fi
    log "$ref: attempt $attempt/$max failed: $(printf '%s' "$out" | tail -n 3 | tr '\n' ' ')"
    lower="$(printf '%s' "$out" | tr '[:upper:]' '[:lower:]')"
    if ! printf '%s' "$lower" | grep -Eq "$RETRYABLE"; then
      if printf '%s' "$lower" | grep -Eq "$FATAL"; then
        log "$ref: not retryable (manifest, auth or not found), giving up"
      else
        log "$ref: not a rate-limit or network error, giving up"
      fi
      return 2
    fi
    if [ "$attempt" -ge "$max" ]; then
      log "$ref: still failing after $max attempts, giving up"
      return 1
    fi
    delay="${DELAYS[$((attempt - 1))]:-${DELAYS[${#DELAYS[@]} - 1]}}"
    log "$ref: retrying in ${delay}s"
    sleep "$delay"
    attempt=$((attempt + 1))
  done
}

# 0 when the image is not pinned, or when a local RepoDigest of it is the pinned digest.
digest_ok() { # <image>
  case "$1" in *@sha256:*) ;; *) return 0 ;; esac
  local want="@${1##*@}" d
  while IFS= read -r d; do
    [ "${d##*@}" = "${want#@}" ] && return 0
  done < <(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$1" 2>/dev/null)
  return 1
}

save_cache() { # <image> <file>
  [ -n "$CACHE_DIR" ] || return 0
  { mkdir -p "$CACHE_DIR" && docker save -o "$2" "$1" >/dev/null 2>&1; } \
    || { log "$1: could not write the cache tarball (ignored)"; rm -f "$2"; }
}

pull_one() { # <image>
  local image="$1" file="" rc mirror
  if docker image inspect "$image" >/dev/null 2>&1; then
    if digest_ok "$image"; then
      case "$image" in *@sha256:*) log "$image already present, digest verified" ;; *) log "$image already present" ;; esac
      return 0
    fi
    log "$image: present locally but no RepoDigest matches the pinned digest; pulling it again"
  fi
  if [ -n "$CACHE_DIR" ]; then
    file="$(cache_file "$image")"
    if [ -f "$file" ]; then
      if docker load -i "$file" >/dev/null 2>&1 && docker image inspect "$image" >/dev/null 2>&1 && digest_ok "$image"; then
        log "$image loaded from cache"
        return 0
      fi
      log "$image: cached tarball unusable, pulling instead"
      rm -f "$file"
    fi
  fi
  try_pull "$image" "$ATTEMPTS"; rc=$?
  if [ "$rc" -eq 0 ]; then
    save_cache "$image" "$file"
    return 0
  fi
  [ "$rc" -eq 1 ] || return 1
  case "$image" in *@sha256:*) log "$image: pinned by digest, no mirror fallback"; return 1 ;; esac
  while IFS= read -r mirror; do
    [ -n "$mirror" ] || continue
    log "$image: trying the mirror $mirror"
    if try_pull "$mirror" "$MIRROR_ATTEMPTS" && docker tag "$mirror" "$image" >/dev/null 2>&1; then
      log "$image pulled through the mirror $mirror"
      save_cache "$image" "$file"
      return 0
    fi
  done < <(mirrors_for "$image")
  return 1
}

[ "$#" -gt 0 ] || { echo "usage: $0 IMAGE..." >&2; exit 2; }
rc=0
for image in "$@"; do
  pull_one "$image" || rc=1
done
exit "$rc"
