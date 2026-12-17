#!/usr/bin/env bash
# Restore a backup made by backup.sh.
#
#   ./scripts/restore.sh --drill [latest|<backup>]
#       SAFE practice run: restores the app AND Keycloak dumps into temporary
#       databases (travelmap_drill, keycloak_drill), compares row counts with
#       the live ones (app tables; Keycloak realm, user_entity, credential),
#       then deletes them. Changes nothing. Do this once a month.
#   ./scripts/restore.sh latest            # REPLACE live data with the newest backup
#   ./scripts/restore.sh 20261007-030000   # ... or a named one (see backup.sh --list)
#   ./scripts/restore.sh latest --only app        # only the app database
#   ./scripts/restore.sh latest --only keycloak   # only Keycloak (users, passkeys)
#   --identity FILE   the age PRIVATE key, for an encrypted backup (OPS-02). It never lives on the server:
#                     bring it at restore time and take it away after. FILE - reads it from standard input,
#                     so it never touches the server's disk (from your machine:
#                     ssh server './scripts/restore.sh --drill --identity -' < key.txt; a real restore then
#                     needs --yes). A passphrase-protected key file asks for the passphrase once.
#   --yes      do not ask for confirmation     --dry-run  only print the plan
#   --skip-safety-backup   recovery only: do not back up the current (broken)
#                          data first; the failure message tells you when to use it
#
# A real restore first copies the chosen backup to BACKUP_DIR/.restore-src-*
# (so backup rotation can never delete it), takes a safety backup that never
# rotates, checks every dump with pg_restore -l, then stops backend and
# Keycloak, recreates the databases from the copy, restores Keycloak's
# Terraform state, and starts everything again. If a step fails after the
# databases were dropped, services stay STOPPED and the exact recovery command
# (restore the safety backup) is printed. .env is NOT overwritten: if you are
# rebuilding a dead server, copy <backup>/env to .env yourself first (encrypted backup:
# age -d -i <key> -o .env <backup>/env.age).
#
# Encrypted backups (files ending in .age, docs/security/backups-cifrados.md) are decrypted only inside the
# private working copy (mode 700, removed when the script ends, even on failure): the backup itself stays
# encrypted, and a wrong key stops the restore before anything is touched.
#
# Deleted accounts stay deleted (ACC-01): a backup holds people who deleted their account after it was made.
# Right after the restore, replay-ledger.sh deletes again every account in the deletion ledger (the Docker
# volume) AND in the ledger copy inside the backup, then writes the copy's missing lines back into the volume
# (a server rebuilt from an off-site backup starts with an empty volume): the app rows before anything starts,
# the Keycloak users once Keycloak is healthy and before the backend starts. If that fails the backend stays
# STOPPED: starting it would serve people who asked to be erased.
set -euo pipefail
# shellcheck source=SCRIPTDIR/lib/common.sh
. "$(dirname "$0")/lib/common.sh"
# shellcheck source=SCRIPTDIR/lib/checks.sh
. "$(dirname "$0")/lib/checks.sh"

DRILL=0; ONLY=all; ASSUME_YES=0; WHICH=""; SKIP_SAFETY=0; IDENTITY_FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --drill) DRILL=1; shift ;;
    --only) [ $# -ge 2 ] || die "--only needs app or keycloak"; ONLY="$2"; shift 2 ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --skip-safety-backup) SKIP_SAFETY=1; shift ;;
    --identity) [ $# -ge 2 ] || die "--identity needs the age key file"; IDENTITY_FILE="$2"; shift 2 ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option '$1' (see --help)" ;;
    *) WHICH="$1"; shift ;;
  esac
done
case "$ONLY" in all|app|keycloak) ;; *) die "--only must be app or keycloak" ;; esac

load_config
PG="$COMPOSE_PROJECT_NAME-postgres"
STATE_DIR="${SELFHOST_STATE_DIR:-$SELFHOST_DIR/state}"

[ -n "$WHICH" ] || { [ "$DRILL" = 1 ] && WHICH=latest; } || die "Which backup? Use 'latest' or a name from ./scripts/backup.sh --list"
if [ "$WHICH" = latest ]; then
  WHICH="$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' 2>/dev/null | sort | tail -n 1)"
  [ -n "$WHICH" ] || die "No backups found in $BACKUP_DIR."
fi
SRC="$BACKUP_DIR/$WHICH"
[ -d "$SRC" ] || die "Backup $SRC not found (see ./scripts/backup.sh --list)."

step "Checking backup $WHICH"
(cd "$SRC" && sha256sum --quiet -c SHA256SUMS) || die "Checksums do not match: the backup is damaged."
ok "checksums OK"

# --- Encrypted backups: read the key once, before anything is touched ---------------------------------------
ENCRYPTED=0
if compgen -G "$SRC/*.age" >/dev/null; then ENCRYPTED=1; fi
IDENTITY=""
if [ "$ENCRYPTED" = 1 ] && [ "$DRY_RUN" != 1 ]; then
  [ -n "$IDENTITY_FILE" ] || die "Backup $WHICH is encrypted: pass the age private key with --identity <file> (docs/security/backups-cifrados.md). Nothing was changed."
  command -v age >/dev/null 2>&1 || die "Backup $WHICH is encrypted but age is not installed (sudo apt install age). Nothing was changed."
  # Read once into memory (the path may be a pipe that can be read only once; "-" is standard input, read as
  # fd 0 because /dev/stdin cannot be opened when it is a socket, as under ssh); a passphrase-protected key
  # is itself an age file and is opened here, so the passphrase is asked once.
  if [ "$IDENTITY_FILE" = - ]; then
    IDENTITY="$(cat)" || die "Cannot read the key from standard input. Nothing was changed."
  else
    [ -r "$IDENTITY_FILE" ] || die "Cannot read the key file $IDENTITY_FILE. Nothing was changed."
    IDENTITY="$(cat -- "$IDENTITY_FILE")" || die "Cannot read the key file $IDENTITY_FILE. Nothing was changed."
  fi
  if [ "$(printf '%s\n' "$IDENTITY" | head -n 1)" = "age-encryption.org/v1" ]; then
    IDENTITY="$(printf '%s\n' "$IDENTITY" | age -d)" || die "Could not open the passphrase-protected key. Nothing was changed."
  fi
  [ -n "$IDENTITY" ] || die "The key file $IDENTITY_FILE is empty. Nothing was changed."
fi

# X.age -> X inside <dir>, a private working copy that is removed on exit. The .age files stay, so the
# checksums of the copy can still be verified. env.age stays encrypted: a restore never uses it, and every
# secret not written in clear is one less to clean up (the help above says how to open it by hand).
decrypt_into() { # <dir>
  local f
  for f in "$1"/*.age; do
    [ "$(basename "$f")" != env.age ] || continue
    age -d -i <(printf '%s\n' "$IDENTITY") -o "${f%.age}" "$f" \
      || die "Could not decrypt $(basename "$f"): wrong key (--identity) or a damaged file. Nothing was changed."
  done
}

# How to run restore.sh again on backup <name> (adds --identity when that backup is encrypted).
identity_hint() { # <backup name>
  if compgen -G "$BACKUP_DIR/$1/*.age" >/dev/null; then printf ' --identity <your age key file>'; fi
}

[ "$(docker inspect -f '{{.State.Running}}' "$PG" 2>/dev/null)" = true ] \
  || die "Postgres container $PG is not running. Start it: ./scripts/compose.sh up -d postgres"

psql_pg() { docker exec -i "$PG" psql -U postgres -v ON_ERROR_STOP=1 -q "$@"; }

# Row counts of the app tables (one "table count" line each).
table_counts() {
  docker exec "$PG" psql -U postgres -d "$1" -tA -F' ' -c \
    "SELECT 'users', count(*) FROM users UNION ALL SELECT 'trips', count(*) FROM trips
     UNION ALL SELECT 'destinations', count(*) FROM destinations UNION ALL SELECT 'activities', count(*) FROM activities
     ORDER BY 1"
}

# Row counts of the Keycloak tables that matter for identity.
keycloak_counts() {
  docker exec "$PG" psql -U postgres -d "$1" -tA -F' ' -c \
    "SELECT 'credential', count(*) FROM credential UNION ALL SELECT 'realm', count(*) FROM realm
     UNION ALL SELECT 'user_entity', count(*) FROM user_entity ORDER BY 1"
}

# Every dump we are about to use must be readable BEFORE a database is dropped.
verify_dumps() { # <dir>
  local d="$1" f
  for f in travelmap keycloak; do
    case "$ONLY:$f" in app:keycloak|keycloak:travelmap) continue ;; esac
    [ -s "$d/$f.dump" ] || die "$d/$f.dump is missing or empty."
    docker exec -i "$PG" pg_restore -l < "$d/$f.dump" >/dev/null || die "$d/$f.dump is not readable by pg_restore."
    if dump_has_postgis "$d/$f.dump" && [ "$(psql_pg -d postgres -tA -c "SELECT count(*) FROM pg_available_extensions WHERE name = 'postgis'")" != 1 ]; then
      die "$d/$f.dump uses PostGIS but this Postgres image has no PostGIS (POSTGRES_IMAGE, docs/security/upgrade-postgres-18-postgis.md); nothing was touched."
    fi
  done
}

# PostGIS (ficha 07, migration 0042) lives in its own schema "postgis". Its extension, schema, comment and
# spatial_ref_sys rows need a superuser, and the restore runs as the owner role (--role), so the extension
# is created here as postgres and those entries are left out of the restore list; the rest (the GiST index
# on activities included) restores as before. A dump without PostGIS takes the plain path, unchanged.
POSTGIS_TOC_RE='^[0-9]+; [0-9]+ [0-9]+ (SCHEMA - postgis|EXTENSION - postgis|COMMENT - EXTENSION postgis|TABLE DATA postgis [a-z_]+)( |$)'
dump_has_postgis() { # grep -c reads the whole list: -q would stop early and pipefail would see a SIGPIPE
  [ "$(docker exec -i "$PG" pg_restore -l < "$1" | grep -Ec '^[0-9]+; [0-9]+ [0-9]+ EXTENSION - postgis( |$)')" -gt 0 ]
}

restore_db() { # <db> <owner> <dump>
  local db="$1" owner="$2" dump="$3" list=""
  if dump_has_postgis "$dump"; then list="/tmp/tplan-restore-$db.list"; fi
  psql_pg -d postgres -c "DROP DATABASE IF EXISTS \"$db\" WITH (FORCE)"
  psql_pg -d postgres -c "CREATE DATABASE \"$db\" OWNER \"$owner\" ENCODING 'UTF8' TEMPLATE template0"
  psql_pg -d "$db" -c "ALTER SCHEMA public OWNER TO \"$owner\""
  if [ -z "$list" ]; then
    docker exec -i "$PG" pg_restore -U postgres -d "$db" --no-owner --role="$owner" --exit-on-error < "$dump"
    return
  fi
  psql_pg -d "$db" -c "CREATE SCHEMA IF NOT EXISTS postgis AUTHORIZATION \"$owner\""
  psql_pg -d "$db" -c "CREATE EXTENSION IF NOT EXISTS postgis SCHEMA postgis"
  docker exec -i "$PG" pg_restore -l < "$dump" | grep -Ev "$POSTGIS_TOC_RE" | docker exec -i "$PG" sh -c "cat > '$list'"
  docker exec -i "$PG" pg_restore -U postgres -d "$db" --no-owner --role="$owner" --exit-on-error -L "$list" < "$dump"
  docker exec "$PG" rm -f "$list"
}

if [ "$DRILL" = 1 ]; then
  step "Restore drill: $WHICH -> temporary databases travelmap_drill, keycloak_drill"
  if [ "$DRY_RUN" = 1 ]; then say "[dry-run] would $( [ "$ENCRYPTED" = 1 ] && echo "decrypt into a private working copy, ")restore into travelmap_drill and keycloak_drill and compare counts"; exit 0; fi
  DRILL_SRC="$SRC"
  DRILL_COPY=""
  trap 'psql_pg -d postgres -c "DROP DATABASE IF EXISTS travelmap_drill WITH (FORCE)" >/dev/null 2>&1 || true
        psql_pg -d postgres -c "DROP DATABASE IF EXISTS keycloak_drill WITH (FORCE)" >/dev/null 2>&1 || true
        [ -z "$DRILL_COPY" ] || rm -rf "$DRILL_COPY"' EXIT
  if [ "$ENCRYPTED" = 1 ]; then
    umask 077
    DRILL_COPY="$BACKUP_DIR/.restore-src-drill-$(date -u +%Y%m%d-%H%M%S)-$$"
    cp -a "$SRC" "$DRILL_COPY"
    decrypt_into "$DRILL_COPY"
    DRILL_SRC="$DRILL_COPY"
    ok "decrypted into a private working copy (removed when the drill ends)"
  fi
  if [ "$ONLY" != keycloak ]; then
    restore_db travelmap_drill travelmap "$DRILL_SRC/travelmap.dump"
    say "  app table      backup  live-now"
    join <(table_counts travelmap_drill) <(table_counts travelmap) | while read -r t a b; do
      printf '  %-14s %6s  %6s\n' "$t" "$a" "$b"
    done
  fi
  if [ "$ONLY" != app ]; then
    restore_db keycloak_drill keycloak "$DRILL_SRC/keycloak.dump"
    say "  keycloak table backup  live-now"
    kc_drill="$(keycloak_counts keycloak_drill)"
    join <(printf '%s\n' "$kc_drill") <(keycloak_counts keycloak) | while read -r t a b; do
      printf '  %-14s %6s  %6s\n' "$t" "$a" "$b"
    done
    [ "$(printf '%s\n' "$kc_drill" | awk '$1=="realm"{print $2}')" -ge 1 ] \
      || die "keycloak.dump restored but contains no realm: the identity backup is empty."
  fi
  ok "Drill passed: the dumps restore cleanly (live data untouched). Differences above are changes since $WHICH."
  say "  This proves the SQL restores, not that Keycloak boots on it or that logins work; see docs/SELF-HOSTING.md."
  exit 0
fi

say ""
warn "This REPLACES the live $( [ "$ONLY" = all ] && echo "app AND Keycloak databases" || echo "$ONLY database") with backup $WHICH."
say "Anything created after that backup is lost (a safety backup is taken first)."
if [ "$DRY_RUN" = 1 ]; then
  say "[dry-run] copy $WHICH to $BACKUP_DIR/.restore-src-<stamp> (name does not match 20*, so rotation cannot delete it; removed on exit);"
  if [ "$ENCRYPTED" = 1 ]; then say "[dry-run] decrypt the copy with the --identity key (a wrong key stops here, nothing changed);"; fi
  say "[dry-run] backup.sh --no-rotate (safety backup, deletes nothing); re-check checksums and pg_restore -l of the copy;"
  say "[dry-run] stop backend keycloak; restore $ONLY from the copy; restore terraform state; replay the deletion ledger and the backup's copy of it (app rows, then Keycloak users) and write the copy's missing lines back; start; wait ready"
  say "[dry-run] if a step fails after the DROP: prints the recovery command for the safety backup"
  exit 0
fi
if [ "$ASSUME_YES" != 1 ]; then
  [ -t 0 ] || die "Not a terminal: re-run with --yes."
  read -r -p "Type RESTORE to continue: " answer
  [ "$answer" = RESTORE ] || { say "Cancelled."; exit 1; }
fi

# Work from a private copy: the safety backup below must never be able to
# rotate away the backup we are restoring (OPS-02). The name does not match
# 20*, which is what rotation and --list look at.
umask 077
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
COPY="$BACKUP_DIR/.restore-src-$(date -u +%Y%m%d-%H%M%S)-$$"
STOPPED=0; FINISHED=0; SAFETY=""
cleanup() {
  local rc=$?
  rm -rf "$COPY"
  if [ "$rc" -ne 0 ] && [ "$FINISHED" != 1 ] && [ "$STOPPED" = 1 ]; then
    fail "Restore FAILED after services were stopped and databases possibly dropped."
    fail "Backend and Keycloak are left STOPPED on purpose (starting them on a half-restored database could create fresh empty data)."
    if [ -n "$SAFETY" ]; then
      fail "Recover the data as it was before this restore (safety backup $SAFETY):"
      fail "  $SELFHOST_DIR/scripts/restore.sh $SAFETY --only $ONLY --skip-safety-backup --yes$(identity_hint "$SAFETY")"
    fi
    fail "Or retry the same restore after fixing the cause: $SELFHOST_DIR/scripts/restore.sh $WHICH --only $ONLY --skip-safety-backup --yes$(identity_hint "$WHICH")"
    fail "(the backup you chose is still in $SRC)"
  fi
}
trap cleanup EXIT

step "Copying backup $WHICH away from rotation"
cp -a "$SRC" "$COPY"
(cd "$COPY" && sha256sum --quiet -c SHA256SUMS) || die "The copy does not match its checksums."
ok "working copy $COPY"
if [ "$ENCRYPTED" = 1 ]; then
  decrypt_into "$COPY"
  ok "decrypted inside the working copy (removed when this script ends)"
fi
# The ledger copy inside the backup (OPS-02): replayed together with the live ledger, and written back into it.
# The first replay also writes the copy's missing lines back (--write-back); the second needs only to read it.
LEDGER_ARGS=(); WRITE_BACK=()
if [ -f "$COPY/deletion-ledger.log" ]; then LEDGER_ARGS=(--extra-ledger "$COPY/deletion-ledger.log"); WRITE_BACK=(--write-back); fi

if [ "$SKIP_SAFETY" = 1 ]; then
  warn "Skipping the safety backup (--skip-safety-backup)."
else
  step "Safety backup of the current data (never rotates)"
  "$SELFHOST_DIR/scripts/backup.sh" --no-rotate
  SAFETY="$(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' | sort | tail -n 1)"
  ok "safety backup: $SAFETY"
fi

step "Re-checking the backup right before stopping services"
(cd "$COPY" && sha256sum --quiet -c SHA256SUMS) || die "The working copy changed or is damaged; nothing was touched."
verify_dumps "$COPY"
ok "checksums OK, dumps readable"

step "Stopping backend and Keycloak"
STOPPED=1
compose stop backend keycloak

if [ "$ONLY" = all ] || [ "$ONLY" = app ]; then
  step "Restoring app database"
  restore_db travelmap travelmap "$COPY/travelmap.dump"
  ok "travelmap restored"
  step "Deleting again the accounts deleted since this backup (deletion ledger)"
  "$SELFHOST_DIR/scripts/replay-ledger.sh" --app "${LEDGER_ARGS[@]+"${LEDGER_ARGS[@]}"}" "${WRITE_BACK[@]+"${WRITE_BACK[@]}"}"
  WRITE_BACK=()
fi
if [ "$ONLY" = all ] || [ "$ONLY" = keycloak ]; then
  step "Restoring Keycloak database"
  restore_db keycloak keycloak "$COPY/keycloak.dump"
  ok "keycloak restored"
  if [ -f "$COPY/terraform.tar.gz" ]; then
    mkdir -p "$STATE_DIR"
    chmod 700 "$STATE_DIR"
    tar -C "$STATE_DIR" -xzf "$COPY/terraform.tar.gz"
    ok "Terraform state restored"
  fi
fi

step "Starting Keycloak"
compose up -d keycloak
wait_healthy "$COMPOSE_PROJECT_NAME-keycloak" 300
if [ "$ONLY" = all ] || [ "$ONLY" = keycloak ]; then
  step "Deleting again the Keycloak users deleted since this backup (deletion ledger)"
  "$SELFHOST_DIR/scripts/replay-ledger.sh" --keycloak "${LEDGER_ARGS[@]+"${LEDGER_ARGS[@]}"}" "${WRITE_BACK[@]+"${WRITE_BACK[@]}"}"
fi
step "Starting the backend"
compose up -d backend
wait_backend_ready 120
FINISHED=1
ok "Restore complete. Check: ./scripts/status.sh"
