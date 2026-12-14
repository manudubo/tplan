#!/usr/bin/env bash
# The deletion ledger (ACC-01), shared by replay-ledger.sh and backup.sh. Source it after lib/common.sh and
# load_config.
#
# One line per deleted account, `<keycloak id> <UTC time>`, appended by the backend to
# DELETION_LEDGER_PATH=/ledger/deleted-subs.log in the `<project>_ledger` Docker volume. The volume is the live
# copy and is never rotated; backup.sh also puts a copy in every backup (OPS-02), so a server rebuilt from an
# off-site backup still knows who asked to be erased.
#
# Replaceable for tests:
#   LEDGER_READ_CMD     prints the ledger (default: from the backend container or the ledger volume)
#   LEDGER_APPEND_CMD   appends its stdin to the ledger (default: through the ledger volume)

ledger_volume() { printf '%s_ledger' "$COMPOSE_PROJECT_NAME"; }
ledger_image() { printf '%s-backend:local' "$COMPOSE_PROJECT_NAME"; }

# Print the ledger text. An absent ledger (no account was ever deleted, or no volume) is an empty list, not an
# error; a ledger that exists and cannot be read is an error (non-zero).
ledger_read() {
  if [ -n "${LEDGER_READ_CMD:-}" ]; then bash -c "$LEDGER_READ_CMD"; return; fi
  local backend="$COMPOSE_PROJECT_NAME-backend" volume
  volume="$(ledger_volume)"
  if docker inspect "$backend" >/dev/null 2>&1; then
    # docker cp works on a stopped container. "No such file" = no deletion yet; any other failure is an error.
    local tmp rc=0
    tmp="$(mktemp)"
    docker cp "$backend:/ledger/deleted-subs.log" "$tmp" 2>"$tmp.err" || rc=$?
    if [ "$rc" = 0 ]; then cat "$tmp"; rm -f "$tmp" "$tmp.err"; return 0; fi
    if grep -qiE 'could not find|no such file|not found' "$tmp.err"; then rm -f "$tmp" "$tmp.err"; return 0; fi
    rm -f "$tmp" "$tmp.err"
    return 1
  fi
  if docker volume inspect "$volume" >/dev/null 2>&1; then
    docker run --rm --entrypoint sh -v "$volume:/ledger:ro" "$(ledger_image)" \
      -c 'if [ -e /ledger/deleted-subs.log ]; then cat /ledger/deleted-subs.log; fi'
    return
  fi
  warn "No backend container and no $volume volume: there is no deletion ledger."
  return 0
}

# Append stdin to the live ledger. Runs as the backend image's own user (node), so the file keeps the owner the
# backend appends with. Fails when there is no ledger volume: the lines would otherwise be lost silently.
ledger_append() {
  if [ -n "${LEDGER_APPEND_CMD:-}" ]; then bash -c "$LEDGER_APPEND_CMD"; return; fi
  local volume
  volume="$(ledger_volume)"
  docker volume inspect "$volume" >/dev/null 2>&1 \
    || { fail "There is no $volume volume to write the deletion ledger into (deploy the stack first)."; return 1; }
  docker run --rm -i --entrypoint sh -v "$volume:/ledger" "$(ledger_image)" \
    -c 'cat >> /ledger/deleted-subs.log'
}
