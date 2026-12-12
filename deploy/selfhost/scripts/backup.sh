#!/usr/bin/env bash
# Back up everything needed to rebuild the server:
#   travelmap.dump        app database      (pg_dump custom format)
#   keycloak.dump         Keycloak database (users, passkeys, sessions config)
#   terraform.tar.gz      Keycloak Terraform state (deploy/selfhost/state)
#   env                   a copy of .env (SECRETS)
#   deletion-ledger.log   the deletion ledger (ACC-01): ids of deleted accounts, read AFTER the dumps
#   SHA256SUMS            checksums, verified by restore.sh
# into BACKUP_DIR/<date-time>/, optionally copies the new backup off-site with
# rclone (BACKUP_RCLONE_REMOTE), and only THEN keeps the newest BACKUP_KEEP
# backups, here and off-site (BACKUP_OFFSITE_KEEP, default BACKUP_KEEP; 0 = never
# delete off-site). If the off-site copy cannot be made the script exits non-zero,
# keeps the new local backup and deletes NOTHING, so a down remote never shrinks
# your only copies.
#
# Encryption (OPS-02, docs/security/backups-cifrados.md): with
# BACKUP_AGE_RECIPIENTS_FILE set to a file of age PUBLIC keys (age1...), every
# file above is written as <name>.age, encrypted while it is produced: no
# plaintext dump, .env or state ever touches the disk. The private key never
# lives on the server; restore.sh asks for it (--identity). Without
# BACKUP_AGE_RECIPIENTS_FILE the backup is plaintext and stays local: the
# off-site copy is refused (non-zero exit, no rotation).
#
#   ./scripts/backup.sh             # make a backup now
#   ./scripts/backup.sh --dry-run   # show what would happen
#   ./scripts/backup.sh --list      # list existing backups
#   ./scripts/backup.sh --no-rotate # never delete old backups (restore.sh uses this)
# Daily automatic backups: ./scripts/backup-timer.sh install
set -euo pipefail
# shellcheck source=SCRIPTDIR/lib/common.sh
. "$(dirname "$0")/lib/common.sh"
# shellcheck source=SCRIPTDIR/lib/ledger.sh
. "$(dirname "$0")/lib/ledger.sh"

LIST=0
NO_ROTATE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --list) LIST=1; shift ;;
    --no-rotate) NO_ROTATE=1; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument '$1' (see --help)" ;;
  esac
done

load_config
PG="$COMPOSE_PROJECT_NAME-postgres"
STATE_DIR="${SELFHOST_STATE_DIR:-$SELFHOST_DIR/state}"
STAMP_RE='^20[0-9]{6}-[0-9]{6}$'

if [ "$LIST" = 1 ]; then
  [ -d "$BACKUP_DIR" ] || { say "No backups yet ($BACKUP_DIR does not exist)."; exit 0; }
  find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' | sort | while read -r b; do
    kind=plaintext
    if compgen -G "$BACKUP_DIR/$b/*.age" >/dev/null; then kind=encrypted; fi
    printf '%s  %s  %s\n' "$b" "$(du -sh "$BACKUP_DIR/$b" | cut -f1)" "$kind"
  done
  exit 0
fi

# --- Encryption settings, checked before anything is written -----------------------------------------------
RECIPIENTS="${BACKUP_AGE_RECIPIENTS_FILE:-}"
ENCRYPT=0
if [ -n "$RECIPIENTS" ]; then
  ENCRYPT=1
  [ -f "$RECIPIENTS" ] && [ -r "$RECIPIENTS" ] \
    || die "BACKUP_AGE_RECIPIENTS_FILE=$RECIPIENTS is not a readable file: no backup was made."
  # The one key that must never be here: with it next to the backups, the encryption protects nothing.
  if grep -q 'AGE-SECRET-KEY-' "$RECIPIENTS"; then
    die "$RECIPIENTS holds an age PRIVATE key (AGE-SECRET-KEY-...). Only the public key (age1...) belongs on the server: delete this file, keep the private key offline, and put the public key in a new file. No backup was made."
  fi
  grep -qE '^[[:space:]]*(age1[0-9a-z]+|ssh-(ed25519|rsa) )' "$RECIPIENTS" \
    || die "$RECIPIENTS holds no age recipient (a line starting with age1...): no backup was made."
  command -v age >/dev/null 2>&1 \
    || die "BACKUP_AGE_RECIPIENTS_FILE is set but age is not installed (sudo apt install age): no backup was made."
fi
OFFSITE_KEEP="${BACKUP_OFFSITE_KEEP:-$BACKUP_KEEP}"
[[ "$OFFSITE_KEEP" =~ ^[0-9]+$ ]] || die "BACKUP_OFFSITE_KEEP must be a whole number (0 = never delete off-site), got '$OFFSITE_KEEP'."

[ "$(docker inspect -f '{{.State.Running}}' "$PG" 2>/dev/null)" = true ] \
  || die "Postgres container $PG is not running. Start the stack: ./scripts/deploy.sh --no-build"

stamp="$(date -u +%Y%m%d-%H%M%S)"
dest="$BACKUP_DIR/$stamp"
step "Backing up to $dest$( [ "$ENCRYPT" = 1 ] && echo " (encrypted with age)" || echo " (NOT encrypted)")"
if [ "$DRY_RUN" = 1 ]; then
  say "[dry-run] pg_dump travelmap, keycloak; tar $STATE_DIR; copy .env; copy the deletion ledger; $( [ "$ENCRYPT" = 1 ] && echo "each encrypted to $RECIPIENTS as it is written" || echo "plaintext")"
  say "[dry-run] $( [ "$NO_ROTATE" = 1 ] && echo "no rotation" || echo "after the off-site copy, keep newest $BACKUP_KEEP")"
  if [ -n "${BACKUP_RCLONE_REMOTE:-}" ]; then
    if [ "$ENCRYPT" = 1 ]; then
      say "[dry-run] rclone copy -> $BACKUP_RCLONE_REMOTE/$stamp; off-site keep $OFFSITE_KEEP (0 = never delete)"
    else
      say "[dry-run] off-site copy REFUSED: set BACKUP_AGE_RECIPIENTS_FILE first"
    fi
  fi
  exit 0
fi

umask 077
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
# A run killed by SIGKILL or a power cut cannot clean up after itself. Folders from an earlier day are
# leftovers (a restore's working copy holds decrypted dumps): remove them now.
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d \( -name '.incomplete-*' -o -name '.restore-src-*' \) \
  -mmin +1440 -exec rm -rf {} + 2>/dev/null || true
tmp="$BACKUP_DIR/.incomplete-$stamp"
rm -rf "$tmp"
mkdir "$tmp"
trap 'rm -rf "$tmp"' EXIT

encrypt_to() { # <out>: stdin -> age -> <out>.age
  age -R "$RECIPIENTS" -o "$1.age"
}

# An age file starts with this line; anything else (a plaintext dump, an empty file) is a failed encryption.
check_age_file() { # <file>
  [ -s "$1" ] || die "$1 is empty: the encryption failed."
  [ "$(head -n 1 "$1")" = "age-encryption.org/v1" ] || die "$1 is not an age file: the encryption failed."
}

for db in travelmap keycloak; do
  if [ "$ENCRYPT" = 1 ]; then
    # The dump goes to age and, through a FIFO, to pg_restore -l at the same time: the plaintext is checked
    # without being written anywhere. tee -p ignores pg_restore -l closing its input early.
    fifo="$tmp/.check-$db"
    mkfifo -m 600 "$fifo"
    docker exec -i "$PG" pg_restore -l < "$fifo" > /dev/null 2>&1 &
    checker=$!
    if ! docker exec "$PG" pg_dump -U postgres -d "$db" -Fc --no-owner | tee -p "$fifo" | encrypt_to "$tmp/$db.dump"; then
      wait "$checker" 2>/dev/null || true
      die "pg_dump of $db, or its encryption, failed."
    fi
    wait "$checker" || die "the $db dump is not readable by pg_restore."
    rm -f "$fifo"
    check_age_file "$tmp/$db.dump.age"
    ok "$db.dump.age ($(du -h "$tmp/$db.dump.age" | cut -f1))"
  else
    docker exec "$PG" pg_dump -U postgres -d "$db" -Fc --no-owner > "$tmp/$db.dump" \
      || die "pg_dump of $db failed."
    # A dump that pg_restore cannot list is useless; check now, not on restore day.
    docker exec -i "$PG" pg_restore -l < "$tmp/$db.dump" > /dev/null \
      || die "$db.dump is not readable by pg_restore."
    ok "$db.dump ($(du -h "$tmp/$db.dump" | cut -f1))"
  fi
done

if [ -d "$STATE_DIR" ]; then
  if [ "$ENCRYPT" = 1 ]; then
    tar -C "$STATE_DIR" --exclude='.terraform' --exclude='*.tfplan' -czf - . | encrypt_to "$tmp/terraform.tar.gz" \
      || die "tar or encryption of the Terraform state failed."
    check_age_file "$tmp/terraform.tar.gz.age"
    ok "terraform.tar.gz.age"
  else
    tar -C "$STATE_DIR" --exclude='.terraform' --exclude='*.tfplan' -czf "$tmp/terraform.tar.gz" .
    ok "terraform.tar.gz"
  fi
fi

if [ "$ENCRYPT" = 1 ]; then
  encrypt_to "$tmp/env" < "$ENV_FILE" || die "encryption of .env failed."
  check_age_file "$tmp/env.age"
  ok "env.age (secrets, encrypted)"
else
  cp "$ENV_FILE" "$tmp/env"
  ok "env (contains secrets)"
fi

# Last, so it also lists anyone deleted while the dumps ran (restore replays it over both databases).
ledger="$(ledger_read)" \
  || die "The deletion ledger exists but could not be read: no backup was made (one without it could bring deleted accounts back)."
lines="$(printf '%s' "$ledger" | grep -c . || true)"
if [ "$ENCRYPT" = 1 ]; then
  printf '%s' "$ledger" | encrypt_to "$tmp/deletion-ledger.log" || die "encryption of the deletion ledger failed."
  check_age_file "$tmp/deletion-ledger.log.age"
  ok "deletion-ledger.log.age ($lines line(s))"
else
  printf '%s' "$ledger" > "$tmp/deletion-ledger.log"
  ok "deletion-ledger.log ($lines line(s))"
fi

(cd "$tmp" && sha256sum -- * > SHA256SUMS)
(cd "$tmp" && sha256sum --quiet -c SHA256SUMS) || die "the new backup does not match its own checksums."
mv "$tmp" "$dest"
trap - EXIT
ok "Backup complete: $dest"

# Off-site first: rotation deletes old copies, so it must never run when the
# new backup is not safely elsewhere. Failure is a non-zero exit (a timer must
# not look green) but the local backup stays.
if [ -n "${BACKUP_RCLONE_REMOTE:-}" ]; then
  [ "$ENCRYPT" = 1 ] \
    || die "BACKUP_RCLONE_REMOTE is set but BACKUP_AGE_RECIPIENTS_FILE is not: an unencrypted backup (.env, the Terraform state, personal data) is never copied off-site, and old backups were NOT rotated. The local backup is fine: $dest. Set up the age key: docs/security/backups-cifrados.md"
  command -v rclone >/dev/null 2>&1 \
    || die "BACKUP_RCLONE_REMOTE is set but rclone is not installed: NO off-site copy was made and old backups were NOT rotated. The local backup is fine: $dest. Install rclone (sudo apt install rclone) or unset BACKUP_RCLONE_REMOTE."
  rclone copy "$dest" "$BACKUP_RCLONE_REMOTE/$stamp" \
    || die "rclone copy to $BACKUP_RCLONE_REMOTE/$stamp failed: old backups were NOT rotated. The local backup is fine: $dest"
  rclone check "$dest" "$BACKUP_RCLONE_REMOTE/$stamp" --one-way \
    || die "the off-site copy $BACKUP_RCLONE_REMOTE/$stamp does not match the local backup: old backups were NOT rotated."
  ok "Copied off-site to $BACKUP_RCLONE_REMOTE/$stamp"
fi

# Rotation: keep the newest BACKUP_KEEP backups (skipped with --no-rotate).
if [ "$NO_ROTATE" = 1 ]; then
  say "Rotation skipped (--no-rotate)."
  exit 0
fi
mapfile -t all < <(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' | sort)
excess=$(( ${#all[@]} - BACKUP_KEEP ))
if [ "$excess" -gt 0 ]; then
  for old in "${all[@]:0:$excess}"; do
    rm -rf "${BACKUP_DIR:?}/$old"
    say "  removed old backup $old"
  done
fi

# Off-site rotation: the privacy promise (a deleted account leaves the backups after BACKUP_KEEP days) holds
# for the off-site copy too. Only folders named like a backup are ever deleted there.
if [ -n "${BACKUP_RCLONE_REMOTE:-}" ] && [ "$OFFSITE_KEEP" -gt 0 ]; then
  remote_list="$(rclone lsf --dirs-only "$BACKUP_RCLONE_REMOTE")" \
    || die "Could not list $BACKUP_RCLONE_REMOTE: off-site backups were NOT rotated."
  mapfile -t remote < <(printf '%s\n' "$remote_list" | sed 's#/$##' | { grep -E "$STAMP_RE" || true; } | sort)
  excess=$(( ${#remote[@]} - OFFSITE_KEEP ))
  if [ "$excess" -gt 0 ]; then
    for old in "${remote[@]:0:$excess}"; do
      rclone purge "$BACKUP_RCLONE_REMOTE/$old" || die "Could not delete the off-site backup $old: off-site rotation stopped there."
      say "  removed old off-site backup $old"
    done
  fi
fi
