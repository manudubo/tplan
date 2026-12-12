#!/usr/bin/env bash
# Stand-in for the docker CLI in encrypted-backup.test.ts. deploy/selfhost/scripts/backup.sh, restore.sh and
# replay-ledger.sh talk to Postgres through `docker exec <container> pg_dump|pg_restore|psql ...`; this runs
# the REAL client tools against the local test server instead, with the database and role names travelmap and
# keycloak (and their *_drill twins) renamed to "$SHIM_PREFIX<name>" so the test never touches anything else.
# The deletion ledger volume is the file $SHIM_LEDGER. Every call is logged to $SHIM_LOG.
#   SHIM_PREFIX, SHIM_LEDGER, SHIM_LOG   required
#   SHIM_CP_HOOK                         a command run before the ledger is read (simulates a deletion
#                                        that lands between the dumps and the ledger copy)
#   PGHOST, PGPORT, PGUSER, PGPASSWORD   the test server
set -uo pipefail
echo "docker $*" >> "$SHIM_LOG"

map_name() { # rename travelmap/keycloak(_drill) wherever they stand as a whole word, also inside SQL text
  printf '%s' "$1" | sed -E "s/(^|[^A-Za-z0-9_])(travelmap|keycloak)(_drill)?([^A-Za-z0-9_]|$)/\\1${SHIM_PREFIX}\\2\\3\\4/g; s/(^|[^A-Za-z0-9_])(travelmap|keycloak)(_drill)?([^A-Za-z0-9_]|$)/\\1${SHIM_PREFIX}\\2\\3\\4/g"
}

case "${1:-}" in
  inspect)
    case "$*" in *State.Running*) echo true ;; *) echo healthy ;; esac
    exit 0 ;;
  compose) exit 0 ;;
  volume) exit 0 ;;
  cp) # docker cp <backend>:/ledger/deleted-subs.log <dest>
    if [ -n "${SHIM_CP_HOOK:-}" ]; then bash -c "$SHIM_CP_HOOK" || exit 1; fi
    if [ -f "$SHIM_LEDGER" ]; then cp "$SHIM_LEDGER" "$3"; exit 0; fi
    echo "Error response from daemon: Could not find the file /ledger/deleted-subs.log in container" >&2
    exit 1 ;;
  run) # the ledger volume: append (write-back) or print
    case "$*" in
      *"cat >> /ledger/deleted-subs.log"*) cat >> "$SHIM_LEDGER"; exit $? ;;
      *"cat /ledger/deleted-subs.log"*) [ -f "$SHIM_LEDGER" ] && cat "$SHIM_LEDGER"; exit 0 ;;
    esac
    echo "shim: unexpected docker run" >&2; exit 1 ;;
  exec) ;;
  *) echo "shim: unexpected docker $1" >&2; exit 1 ;;
esac

shift
[ "${1:-}" = -i ] && shift
shift # container
tool="$1"; shift
case "$tool" in
  node) echo 200; exit 0 ;;               # backend_get_status: /api/health/ready
  pg_dump|pg_restore|psql) ;;
  *) echo "shim: unexpected tool $tool" >&2; exit 1 ;;
esac
args=(); prev=""
for a in "$@"; do
  if [ "$prev" = -U ]; then args+=("$PGUSER"); else args+=("$(map_name "$a")"); fi
  prev="$a"
done
exec "$tool" "${args[@]}"
