#!/usr/bin/env bash
# Clean the runner between jobs (audit 2026-12-12 OPS-03): what one job leaves must not reach the next.
# PREPARED, NOT INSTALLED: docs/security/ops-03-runners-efimeros.md says how to wire it.
#
#   job-cleanup.sh            # as the runner user: wipe the workspace and caches, prune Docker, report
#   DRY_RUN=1 job-cleanup.sh  # print what would be removed, remove nothing
#
# Two ways to run it, both as the runner user (never root):
#   - after every job of a persistent runner: ACTIONS_RUNNER_HOOK_JOB_COMPLETED=<this file>
#     (drop-in job-cleanup.conf.example for travelmap-runner.service);
#   - before and after every job of an ephemeral runner (jit-runner.sh calls it).
#
# What it does:
#   1. empties the work folder (_work: checkouts, _temp, _actions, _tool) and _diag of the runner;
#   2. empties ~/.cache (Playwright browsers included: a job could have changed them) but keeps ~/.npm,
#      whose entries npm checks against the lockfile integrity hashes;
#   3. removes stopped containers, unused volumes and networks, and images and build cache older than
#      CLEANUP_IMAGE_RETENTION (default 168h; 0 = all unused). Images a job retagged are removed too
#      once unused; pinned images are re-verified by scripts/ci/docker-pull-retry.sh anyway;
#   4. lists the runner user's own systemd units and warns about any that is not expected (a job
#      that installed a user service to stay alive), without touching them.
#
# Settings (environment):
#   RUNNER_DIR                 the runner folder (default ~/actions-runner<instance>, see install.sh)
#   CLEANUP_IMAGE_RETENTION    e.g. 168h, 24h, 0 (default 168h)
#   CLEANUP_KEEP_CACHE         space-separated names under ~/.cache to keep (default none)
#   CLEANUP_EXPECTED_UNITS     user units that may exist (default: the kit's own and rootless Docker)
set -uo pipefail

DRY_RUN="${DRY_RUN:-0}"
HOME_DIR="${CLEANUP_HOME:-$HOME}"
RUNNER_DIR="${RUNNER_DIR:-$HOME_DIR/actions-runner}"
RETENTION="${CLEANUP_IMAGE_RETENTION:-168h}"
KEEP_CACHE="${CLEANUP_KEEP_CACHE:-}"
EXPECTED_UNITS="${CLEANUP_EXPECTED_UNITS:-docker.service docker.socket diag-keep.service diag-keep.timer docker-tidy.service docker-tidy.timer}"

log() { printf 'job-cleanup: %s\n' "$*"; }
die() { printf 'job-cleanup: %s\n' "$*" >&2; exit 2; }

# Fail closed before deleting anything: never as root, never outside the runner's own home.
[ "$(id -u)" != 0 ] || [ "${CLEANUP_ALLOW_ROOT:-0}" = 1 ] || die "refusing to run as root (run it as the runner user)"
[[ "$HOME_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] && [ "$HOME_DIR" != / ] || die "home '$HOME_DIR' is not a plain absolute path"
[[ "$RUNNER_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "RUNNER_DIR '$RUNNER_DIR' is not a plain absolute path"
case "$RUNNER_DIR/" in "$HOME_DIR"/?*) ;; *) die "RUNNER_DIR '$RUNNER_DIR' is not inside $HOME_DIR" ;; esac
case "$RUNNER_DIR" in *..*) die "RUNNER_DIR must not contain '..'" ;; esac
[[ "$RETENTION" =~ ^(0|[1-9][0-9]*h)$ ]] || die "CLEANUP_IMAGE_RETENTION must be 0 or a number of hours like 168h"

empty_dir() { # <dir> [names to keep...]: remove everything inside, keep the folder itself
  local dir="$1" entry name keep; shift
  [ -d "$dir" ] || return 0
  for entry in "$dir"/* "$dir"/.[!.]* "$dir"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name="${entry##*/}"
    for keep in "$@"; do [ "$name" = "$keep" ] && continue 2; done
    if [ "$DRY_RUN" = 1 ]; then log "[dry-run] would remove $entry"; else rm -rf -- "$entry"; fi
  done
}

log "workspace: emptying $RUNNER_DIR/_work and $RUNNER_DIR/_diag"
empty_dir "$RUNNER_DIR/_work"
empty_dir "$RUNNER_DIR/_diag"
log "caches: emptying $HOME_DIR/.cache${KEEP_CACHE:+ (keeping $KEEP_CACHE)}; ~/.npm stays (integrity-checked)"
# shellcheck disable=SC2086  # KEEP_CACHE is a space-separated list of names
empty_dir "$HOME_DIR/.cache" $KEEP_CACHE

if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  filter=(); [ "$RETENTION" = 0 ] || filter=(--filter "until=$RETENTION")
  for cmd in "container prune -f" "network prune -f" "volume prune -af" "image prune -af" "builder prune -af"; do
    # shellcheck disable=SC2206  # the fixed sub-commands above are split on purpose
    args=($cmd)
    case "$cmd" in image*|builder*) args+=("${filter[@]}") ;; esac
    if [ "$DRY_RUN" = 1 ]; then log "[dry-run] docker ${args[*]}"; else docker "${args[@]}" >/dev/null 2>&1 || log "docker ${args[*]} failed (ignored)"; fi
  done
  log "docker: pruned (images and build cache older than ${RETENTION/#0/any age})"
else
  log "docker: no daemon for this user, nothing to prune"
fi

unexpected=()
if command -v systemctl >/dev/null 2>&1; then
  while read -r unit _; do
    [ -n "$unit" ] || continue
    case " $EXPECTED_UNITS " in *" $unit "*) ;; *) unexpected+=("$unit") ;; esac
  done < <(systemctl --user list-unit-files --no-legend --state=enabled,static,generated,linked 2>/dev/null \
             | grep -E '\.(service|timer|socket|path)[[:space:]]' || true)
fi
if [ "${#unexpected[@]}" -gt 0 ]; then
  # A warning in the job log and in the journal; removing a unit is the owner's call.
  printf '::warning::job-cleanup: unexpected user units for %s: %s\n' "$(id -un 2>/dev/null || echo runner)" "${unexpected[*]}"
  log "unexpected user units: ${unexpected[*]} (check: systemctl --user status <unit>)"
fi
log "done"
exit 0
