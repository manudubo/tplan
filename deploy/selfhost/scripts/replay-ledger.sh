#!/usr/bin/env bash
# Delete again the accounts that were deleted after a backup was made (ACC-01).
#
#   ./scripts/replay-ledger.sh --app        # delete their app rows (the data goes by cascade)
#   ./scripts/replay-ledger.sh --keycloak   # delete their Keycloak users (Keycloak must be running)
#   ./scripts/replay-ledger.sh --app --keycloak
#   --extra-ledger FILE   also replay the ids in FILE (a ledger copy from a backup, OPS-02); repeatable
#   --write-back          append to the live ledger the lines of --extra-ledger whose id it lacks, so a
#                         server rebuilt from a backup keeps the full list for the next backup and restore
#   --dry-run   list how many ids would be replayed, change nothing
#
# restore.sh runs this after it restores a backup, so a person who deleted their account is not brought back
# by an older backup: --app right after the app database is restored (before the backend starts) and
# --keycloak once Keycloak is healthy (before the backend starts). It passes the ledger copy inside the
# backup as --extra-ledger. Run by hand after a restore that did not use restore.sh. Idempotent: an id that
# is already gone changes nothing.
#
# The ledger is one line per deleted account, `<keycloak id> <UTC time>`, written by the backend into the
# `ledger` Docker volume, which no rotation touches (docs/SELF-HOSTING.md, "Deleting an account"). backup.sh
# also keeps a copy in every backup (encrypted when BACKUP_AGE_RECIPIENTS_FILE is set), because the volume
# dies with the server. Nothing but random ids is read or printed: no e-mail, no name.
#
# Fail closed: if the ledger or an --extra-ledger cannot be read, or one delete fails, the script stops with a
# non-zero exit and restore.sh leaves the backend stopped, because starting it would serve the people the
# ledger says are gone.
# Replaceable for tests (see also lib/ledger.sh: LEDGER_READ_CMD, LEDGER_APPEND_CMD):
#   LEDGER_DB_DELETE_CMD   deletes the app row of keycloak id "$1"
#   LEDGER_KC_DELETE_CMD   deletes the Keycloak user "$1" (404 must exit 0)
set -euo pipefail
# shellcheck source=SCRIPTDIR/lib/common.sh
. "$(dirname "$0")/lib/common.sh"
# shellcheck source=SCRIPTDIR/lib/ledger.sh
. "$(dirname "$0")/lib/ledger.sh"

DO_APP=0; DO_KC=0; WRITE_BACK=0; EXTRA=()
while [ $# -gt 0 ]; do
  case "$1" in
    --app) DO_APP=1; shift ;;
    --keycloak) DO_KC=1; shift ;;
    --extra-ledger) [ $# -ge 2 ] || die "--extra-ledger needs a file"; EXTRA+=("$2"); shift 2 ;;
    --write-back) WRITE_BACK=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument '$1' (see --help)" ;;
  esac
done
[ "$DO_APP" = 1 ] || [ "$DO_KC" = 1 ] || die "Say what to replay: --app and/or --keycloak (see --help)."

load_config
PG="$COMPOSE_PROJECT_NAME-postgres"
LEDGER_ID_RE='^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$'  # a Keycloak id; anything else is not replayed

live="$(ledger_read)" || die "The deletion ledger exists but could not be read: nothing was replayed. Do not start the backend until it is."
extra=""
for f in "${EXTRA[@]+"${EXTRA[@]}"}"; do
  [ -f "$f" ] && [ -r "$f" ] || die "The ledger copy $f cannot be read: nothing was replayed. Do not start the backend until it is."
  extra+="$(cat -- "$f")"$'\n'
done
text="$live"$'\n'"$extra"
ids=()
while read -r id _rest; do
  [ -n "${id:-}" ] || continue
  if [[ "$id" =~ $LEDGER_ID_RE ]]; then ids+=("$id"); else warn "skipping a ledger line that is not a Keycloak id"; fi
done <<< "$text"
# One id once, however many lines.
mapfile -t ids < <(printf '%s\n' "${ids[@]+"${ids[@]}"}" | awk 'NF && !seen[$0]++')

say "Deletion ledger: ${#ids[@]} account(s) to delete again."

# --write-back: the valid lines of the copies whose id the live ledger lacks, once each, as they were written.
if [ "$WRITE_BACK" = 1 ] && [ -n "$extra" ]; then
  declare -A known=()
  while read -r id _rest; do
    if [[ "${id:-}" =~ $LEDGER_ID_RE ]]; then known["$id"]=1; fi
  done <<< "$live"
  missing=""
  while read -r id when _rest; do
    [[ "${id:-}" =~ $LEDGER_ID_RE ]] || continue
    [ -z "${known[$id]:-}" ] || continue
    known["$id"]=1
    [[ "${when:-}" =~ ^[0-9][0-9TZ:.+-]*$ ]] || when=restored   # only a time goes back in, never other text
    missing+="$id $when"$'\n'
  done <<< "$extra"
  missing="${missing%$'\n'}"
  if [ -z "$missing" ]; then
    ok "the live ledger already lists every account in the backup's copy"
  elif [ "$DRY_RUN" = 1 ]; then
    say "  [dry-run] would add $(printf '%s\n' "$missing" | wc -l | tr -d ' ') line(s) from the backup's copy to the live ledger"
  else
    printf '%s\n' "$missing" | ledger_append \
      || die "Could not write the backup's ledger lines into the live ledger: stopped. Do not start the backend until it is."
    ok "added $(printf '%s\n' "$missing" | wc -l | tr -d ' ') line(s) from the backup's copy to the live ledger"
  fi
fi

[ "${#ids[@]}" -gt 0 ] || { ok "Nothing to replay."; exit 0; }

db_delete() {
  if [ -n "${LEDGER_DB_DELETE_CMD:-}" ]; then bash -c "$LEDGER_DB_DELETE_CMD" _ "$1"; return; fi
  # The id travels as a psql variable (:'kid' is quoted by psql), never as SQL text.
  printf '%s\n' "DELETE FROM users WHERE keycloak_id = :'kid';" \
    | docker exec -i "$PG" psql -U postgres -d travelmap -v ON_ERROR_STOP=1 -q -v "kid=$1"
}

if [ "$DO_APP" = 1 ]; then
  step "Deleting their app rows"
  for id in "${ids[@]}"; do
    if [ "$DRY_RUN" = 1 ]; then say "  [dry-run] would delete the app row of $id"; continue; fi
    db_delete "$id" || die "Could not delete the app row of $id: stopped."
  done
  [ "$DRY_RUN" = 1 ] || ok "app rows of ${#ids[@]} account(s) deleted (or already gone)"
fi

if [ "$DO_KC" = 1 ]; then
  step "Deleting their Keycloak users"
  KC_LOCAL_URL="${KC_LOCAL_URL:-http://127.0.0.1:${KC_ADMIN_PORT}/auth}"
  REALM="$KEYCLOAK_REALM"
  AUTH_FILE=""
  kc_delete() {
    if [ -n "${LEDGER_KC_DELETE_CMD:-}" ]; then bash -c "$LEDGER_KC_DELETE_CMD" _ "$1"; return; fi
    local code
    code="$(curl -sS --noproxy '*' --max-time 30 -o /dev/null -w '%{http_code}' -X DELETE -H @"$AUTH_FILE" \
      "$KC_LOCAL_URL/admin/realms/$REALM/users/$1")" || return 1
    case "$code" in 204|404) return 0 ;; *) return 1 ;; esac
  }
  if [ "$DRY_RUN" != 1 ] && [ -z "${LEDGER_KC_DELETE_CMD:-}" ]; then
    require_secrets
    token="$(printf '%s' "$KC_ADMIN_PASSWORD" | curl -fsS --noproxy '*' --max-time 15 \
      --data-urlencode client_id=admin-cli --data-urlencode username=admin \
      --data-urlencode password@- --data-urlencode grant_type=password \
      "$KC_LOCAL_URL/realms/master/protocol/openid-connect/token" \
      | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')" \
      || die "Could not get an admin token from $KC_LOCAL_URL (is Keycloak running?): nothing replayed in Keycloak."
    umask 077
    AUTH_FILE="$(mktemp)"
    trap 'rm -f "$AUTH_FILE"' EXIT
    printf 'Authorization: Bearer %s\n' "$token" > "$AUTH_FILE"
  fi
  for id in "${ids[@]}"; do
    if [ "$DRY_RUN" = 1 ]; then say "  [dry-run] would delete the Keycloak user $id"; continue; fi
    kc_delete "$id" || die "Keycloak refused to delete $id: stopped."
  done
  [ "$DRY_RUN" = 1 ] || ok "Keycloak users of ${#ids[@]} account(s) deleted (or already gone)"
fi
