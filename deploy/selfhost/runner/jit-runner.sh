#!/usr/bin/env bash
# Ephemeral self-hosted runner with a just-in-time (JIT) registration per job (audit 2026-12-12 OPS-03).
# PREPARED, NOT INSTALLED: docs/security/ops-03-runners-efimeros.md says how and when to turn it on.
#
#   sudo jit-runner.sh            # loop: clean -> JIT config -> one job as the runner user -> clean -> ...
#   sudo jit-runner.sh --once     # a single job, then exit (to try it by hand)
#   DRY_RUN=1 jit-runner.sh --once
#
# Why: a persistent runner keeps .runner/.credentials (a job can read them and register a runner of its
# own) and shares its workspace, caches and Docker store between jobs. A JIT runner is registered for
# exactly one job, this script keeps its configuration in memory only, and job-cleanup.sh empties the workspace,
# caches and unused Docker objects before and after it.
# It still shares the host kernel: the stronger step (one microVM or gVisor container per job) is in
# the runbook as the next stage. The network limits come from nftables-runner.sh (per runner user).
#
# Runs as root only to read the API credential and to start the runner as RUNNER_USER (runuser);
# the job itself never runs as root. The credential is a fine-grained token or GitHub App token with
# "Administration: write" on this repository only, in JIT_TOKEN_FILE (root-owned, mode 0400 or 0600).
# It is sent in a header file, never on a command line, and never printed. The JIT configuration
# reaches the runner through ACTIONS_RUNNER_INPUT_JITCONFIG in the environment, not argv.
#
# Settings (environment, e.g. from the unit):
#   RUNNER_REPO       owner/repo (default manudubo/PruebaMapJapan)
#   RUNNER_USER       default gh-runner
#   RUNNER_DIR        the installed runner folder (default /home/<user>/actions-runner)
#   RUNNER_LABELS     comma-separated (default travelmap-ci); the workflows pick runners by vars.RUNNER*
#   RUNNER_GROUP_ID   default 1 (the repository's Default group)
#   JIT_TOKEN_FILE    default /etc/travelmap-runner/jit-token
#   JIT_API           default https://api.github.com
#   JIT_PAUSE         seconds between jobs and after an API error (default 15)
set -uo pipefail

RUNNER_REPO="${RUNNER_REPO:-manudubo/PruebaMapJapan}"
RUNNER_USER="${RUNNER_USER:-gh-runner}"
RUNNER_DIR="${RUNNER_DIR:-/home/$RUNNER_USER/actions-runner}"
RUNNER_LABELS="${RUNNER_LABELS:-travelmap-ci}"
RUNNER_GROUP_ID="${RUNNER_GROUP_ID:-1}"
JIT_TOKEN_FILE="${JIT_TOKEN_FILE:-/etc/travelmap-runner/jit-token}"
JIT_API="${JIT_API:-https://api.github.com}"
JIT_PAUSE="${JIT_PAUSE:-15}"
DRY_RUN="${DRY_RUN:-0}"
ONCE=0
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLEANUP="${JIT_CLEANUP:-$HERE/job-cleanup.sh}"

log() { printf 'jit-runner: %s\n' "$*" >&2; }
die() { log "$*"; exit 2; }

for a in "$@"; do
  case "$a" in
    --once) ONCE=1 ;;
    -h|--help) sed -n '2,31p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument '$a' (see --help)" ;;
  esac
done

# Fail closed on anything that ends up in a path, a JSON body or a URL.
[[ "$RUNNER_REPO" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] || die "RUNNER_REPO must be owner/repo (a repository, never an org)"
[[ "$RUNNER_USER" =~ ^[a-z_][a-z0-9_-]{0,30}$ ]] && [ "$RUNNER_USER" != root ] || die "RUNNER_USER must be a plain non-root user name"
[[ "$RUNNER_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "RUNNER_DIR must be a plain absolute path"
[[ "$RUNNER_LABELS" =~ ^[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+)*$ ]] || die "RUNNER_LABELS: letters, digits, . _ - and commas only"
[[ "$RUNNER_GROUP_ID" =~ ^[0-9]+$ ]] || die "RUNNER_GROUP_ID must be a number"
[[ "$JIT_API" =~ ^https://[A-Za-z0-9.-]+(/[A-Za-z0-9._/-]*)?$ ]] || die "JIT_API must be an https URL"
[[ "$JIT_PAUSE" =~ ^[0-9]+$ ]] || die "JIT_PAUSE must be a number of seconds"

check_token_file() {
  [ -f "$JIT_TOKEN_FILE" ] && [ ! -L "$JIT_TOKEN_FILE" ] || die "$JIT_TOKEN_FILE is missing or a symlink (runbook, JIT step)"
  local mode owner
  mode="$(stat -c '%a' "$JIT_TOKEN_FILE")"; owner="$(stat -c '%U' "$JIT_TOKEN_FILE")"
  case "$mode" in 400|600) ;; *) die "$JIT_TOKEN_FILE has mode $mode; it must be 0400 or 0600" ;; esac
  [ "$owner" = root ] || [ "${JIT_ALLOW_NONROOT_TOKEN:-0}" = 1 ] || die "$JIT_TOKEN_FILE must belong to root, not $owner"
}

# One JIT config, printed on stdout (the caller keeps it in a variable only).
request_jitconfig() {
  local name body hdr out rc
  name="eph-$(hostname -s 2>/dev/null || echo host)-$(date +%s)-$$"
  body="$(python3 -I -c '
import json, sys
name, group, labels = sys.argv[1], int(sys.argv[2]), sys.argv[3].split(",")
print(json.dumps({"name": name, "runner_group_id": group, "labels": labels, "work_folder": "_work"}))' \
    "$name" "$RUNNER_GROUP_ID" "$RUNNER_LABELS")" || return 1
  hdr="$(mktemp)"; chmod 600 "$hdr"
  # The token goes to curl in a header file (-H @file), so it is never in argv or in a log.
  { printf 'Authorization: Bearer '; tr -d '\r\n' < "$JIT_TOKEN_FILE"; printf '\n'; } > "$hdr"
  out="$(curl -sS --fail-with-body --max-time 30 -X POST -H @"$hdr" -H 'Accept: application/vnd.github+json' \
    -H 'X-GitHub-Api-Version: 2022-11-28' --data "$body" \
    "$JIT_API/repos/$RUNNER_REPO/actions/runners/generate-jitconfig")"; rc=$?
  rm -f "$hdr"
  if [ "$rc" != 0 ]; then log "generate-jitconfig failed (curl exit $rc): $(printf '%s' "$out" | head -c 200 | tr -d '\n')"; return 1; fi
  printf '%s' "$out" | python3 -I -c 'import json,sys; v=json.load(sys.stdin).get("encoded_jit_config",""); assert v; print(v)' 2>/dev/null \
    || { log "generate-jitconfig answered without encoded_jit_config"; return 1; }
}

cleanup() {
  if [ "$DRY_RUN" = 1 ]; then log "[dry-run] would run $CLEANUP as $RUNNER_USER"; return 0; fi
  runuser -u "$RUNNER_USER" -- env HOME="/home/$RUNNER_USER" RUNNER_DIR="$RUNNER_DIR" "$CLEANUP" || log "cleanup failed (continuing)"
}

one_job() {
  local jit
  cleanup
  jit="$(request_jitconfig)" || return 1
  log "JIT runner registered for one job (labels $RUNNER_LABELS)"
  if [ "$DRY_RUN" = 1 ]; then
    log "[dry-run] would run $RUNNER_DIR/run.sh as $RUNNER_USER with the JIT config in its environment"
  else
    # -m keeps the environment, so the JIT config is never on a command line (ps, /proc/*/cmdline).
    ACTIONS_RUNNER_INPUT_JITCONFIG="$jit" runuser -m -u "$RUNNER_USER" -- "$RUNNER_DIR/run.sh"
    log "job finished (run.sh exit $?)"
  fi
  unset jit
  cleanup
}

if [ "$DRY_RUN" != 1 ]; then
  [ "$(id -u)" = 0 ] || die "run as root (it starts the runner as $RUNNER_USER)"
  [ -x "$RUNNER_DIR/run.sh" ] || die "$RUNNER_DIR/run.sh not found: install the runner first (install.sh without RUNNER_TOKEN)"
  [ ! -f "$RUNNER_DIR/.runner" ] || die "$RUNNER_DIR/.runner exists: this folder is still registered as a persistent runner (uninstall.sh first)"
fi
check_token_file

while :; do
  one_job || { [ "$ONCE" = 1 ] && exit 1; sleep "$JIT_PAUSE"; continue; }
  [ "$ONCE" = 0 ] || exit 0
  sleep "$JIT_PAUSE"
done
