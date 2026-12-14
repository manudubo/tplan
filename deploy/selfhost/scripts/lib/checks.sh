#!/usr/bin/env bash
# Port and container checks shared by deploy.sh and status.sh. Source it.

# Print "port<TAB>process" for every listening TCP port on the host.
listening_ports() {
  if command -v ss >/dev/null 2>&1; then
    ss -ltnpH 2>/dev/null | awk '{
      addr=$4; sub(/.*:/, "", addr);
      proc=$0; if (match(proc, /users:\(\("[^"]+"/)) { proc=substr(proc, RSTART+9, RLENGTH-9) } else { proc="?" }
      print addr "\t" proc }' | sort -un
  else
    # Fallback without iproute2: /proc/net/tcp{,6}, state 0A = LISTEN.
    local f
    for f in /proc/net/tcp /proc/net/tcp6; do
      [ -r "$f" ] || continue
      awk 'NR>1 && $4=="0A" { split($2,a,":"); print a[2] }' "$f"
    done | while read -r hex; do printf '%d\t?\n' "0x$hex"; done | sort -un
  fi
}

port_in_use() {
  listening_ports | awk -F'\t' -v p="$1" '$1==p {found=1} END {exit !found}'
}

# Host ports our compose project publishes right now (so a re-deploy does
# not flag its own ports as conflicts).
our_published_ports() {
  docker ps --filter "label=com.docker.compose.project=$COMPOSE_PROJECT_NAME" \
    --format '{{.Ports}}' 2>/dev/null | tr ',' '\n' | sed -n 's/.*:\([0-9][0-9]*\)->.*/\1/p' | sort -u
}

# Ports this configuration will publish on the host.
planned_host_ports() {
  echo "$KC_ADMIN_PORT"
  case "$COMPOSE_PROFILES" in
    *public-proxy*) echo 80; echo 443 ;;
    *local-proxy*) echo "$PROXY_PORT"; echo "$KC_ADMIN_PROXY_PORT" ;;
  esac
}

# Fail when a planned port is taken by something that is not this stack.
check_port_conflicts() {
  local port ours dup conflicts=0
  # Two settings on one port (e.g. KC_ADMIN_PROXY_PORT = PROXY_PORT): compose would fail half-way.
  dup="$(planned_host_ports | sort | uniq -d | tr '\n' ' ')"
  if [ -n "$dup" ]; then
    fail "Port(s) ${dup% } planned twice: PROXY_PORT, KC_ADMIN_PORT and KC_ADMIN_PROXY_PORT must all differ."
    return 1
  fi
  ours="$(our_published_ports)"
  for port in $(planned_host_ports); do
    if printf '%s\n' "$ours" | grep -qx "$port"; then
      continue
    fi
    if port_in_use "$port"; then
      fail "Port $port is already used by another program on this server ($(listening_ports | awk -F'\t' -v p="$port" '$1==p {print $2}' | head -1))."
      conflicts=1
    fi
  done
  if [ "$conflicts" = 1 ]; then
    say "  Pick free ports in .env (PROXY_PORT, KC_ADMIN_PORT, KC_ADMIN_PROXY_PORT). Used ports: $(listening_ports | cut -f1 | tr '\n' ' ')"
    return 1
  fi
  return 0
}

# Containers NOT in our project whose names collide with ours.
foreign_name_conflicts() {
  local name svc
  for svc in postgres backend keycloak proxy proxy-public cloudflared; do
    name="$COMPOSE_PROJECT_NAME-$svc"
    if docker ps -a --format '{{.Names}}' | grep -qx "$name"; then
      local project
      project="$(docker inspect -f '{{ index .Config.Labels "com.docker.compose.project" }}' "$name" 2>/dev/null || true)"
      [ "$project" = "$COMPOSE_PROJECT_NAME" ] || printf '%s\n' "$name"
    fi
  done
}

container_health() {
  docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null || echo missing
}

# Wait for a container's healthcheck to report healthy.
wait_healthy() {
  local name="$1" seconds="${2:-180}" waited=0 state
  while [ "$waited" -lt "$seconds" ]; do
    state="$(container_health "$name")"
    [ "$state" = healthy ] && return 0
    sleep 3
    waited=$((waited + 3))
  done
  fail "$name is '$(container_health "$name")' after ${seconds}s. Logs: ./scripts/compose.sh logs --tail=50 ${name#"$COMPOSE_PROJECT_NAME"-}"
  return 1
}

# GET a URL from inside the backend container (no curl needed there).
backend_get_status() {
  docker exec "$COMPOSE_PROJECT_NAME-backend" node -e \
    "fetch('http://127.0.0.1:8787$1').then(r=>{console.log(r.status)},()=>console.log('000'))" 2>/dev/null || echo 000
}

wait_backend_ready() {
  local seconds="${1:-120}" waited=0 code
  while [ "$waited" -lt "$seconds" ]; do
    code="$(backend_get_status /api/health/ready)"
    [ "$code" = 200 ] && return 0
    sleep 3
    waited=$((waited + 3))
  done
  fail "/api/health/ready answered $code after ${seconds}s. Logs: ./scripts/compose.sh logs --tail=50 backend"
  return 1
}

# Number of applied drizzle migrations (empty when the table does not exist).
applied_migrations() {
  docker exec "$COMPOSE_PROJECT_NAME-postgres" psql -U postgres -d travelmap -tAc \
    "SELECT count(*) FROM drizzle.__drizzle_migrations" 2>/dev/null || echo 0
}

# MAIL-01: what the e-mail setup is, one line per fact. Needs ok/say and a `bad`
# function (counts a problem) from the caller. Never prints the SMTP password.
mail_status_report() {
  if [ -z "${MAIL_FROM_ADDRESS:-}" ]; then
    bad "no sender: set MAIL_FROM (and MAIL_FROM_NAME) in .env, then ./scripts/keycloak-apply.sh"
  else
    ok "From in effect: $MAIL_FROM_DISPLAY_NAME <$MAIL_FROM_ADDRESS>"
    case "${EMAIL_PROVIDER:-smtp}" in
      resend)
        [ -n "${RESEND_API_KEY:-}" ] && ok "Resend API key: set (not shown)" || bad "EMAIL_PROVIDER=resend but RESEND_API_KEY is empty" ;;
      *)
        if [ -z "${SMTP_HOST:-}" ]; then
          bad "SMTP is not configured (SMTP_HOST is empty)"
        elif [ -z "${SMTP_USER:-}" ] || [ -z "${SMTP_PASS:-}" ]; then
          bad "SMTP ${SMTP_HOST}: login incomplete (SMTP_USER and SMTP_PASS must both be set; password never shown)"
        else
          ok "SMTP configured: ${SMTP_HOST}:${SMTP_PORT:-587} (${SMTP_SECURE:-starttls}) as $SMTP_USER, password set (not shown)"
        fi ;;
    esac
    case "$(printf %s "${SMTP_HOST:-}" | tr '[:upper:]' '[:lower:]')" in
      smtp.gmail.com|smtp.googlemail.com)
        if [ -n "${SMTP_USER:-}" ] && [ "$(printf '%s' "$SMTP_USER" | tr '[:upper:]' '[:lower:]')" != "$(printf '%s' "$MAIL_FROM_ADDRESS" | tr '[:upper:]' '[:lower:]')" ]; then
          bad "Gmail rewrites From to the account address: the mail will show $SMTP_USER, not $MAIL_FROM_ADDRESS. Set MAIL_FROM=$SMTP_USER"
        fi
        say "  Gmail notes (from Google's docs as last known, to be verified): an app password needs 2-step verification on the account;"
        say "  Gmail shows the account address as From whatever you set; sending is limited to approximately 500 messages a day (to be verified)."
        say "  Test: ./scripts/mail-test.sh you@example.com" ;;
      *) say "  Test: ./scripts/mail-test.sh you@example.com" ;;
    esac
  fi
}

# Backup health for status.sh (RESILIENCE-02). Prints [ OK ] / [WARN] lines with the exact remedy command.
#   backup_health_report <backup dir> [max age in hours, default BACKUP_MAX_AGE_H or 36]
# Reads BACKUP_RCLONE_REMOTE and BACKUP_AGE_RECIPIENTS_FILE from the environment. Warnings only: a missing off-site copy or an old backup is
# something to fix today, not a reason to fail the whole status. Never prints the remote's value, only whether it is set.
backup_health_report() {
  local dir="$1" max_h="${2:-${BACKUP_MAX_AGE_H:-36}}" latest age_h
  case "$max_h" in *[!0-9]*|'') max_h=36 ;; esac
  latest="$(find "$dir" -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' 2>/dev/null | sort | tail -n 1)"
  if [ -z "$latest" ]; then
    warn "no backups yet. Fix: ./scripts/backup.sh   and   ./scripts/backup-timer.sh install"
  else
    age_h=$(( ( $(date +%s) - $(stat -c %Y "$dir/$latest") ) / 3600 ))
    if [ "$age_h" -le "$max_h" ]; then
      ok "last backup $latest (${age_h}h ago)"
    else
      warn "last backup $latest is ${age_h}h old (limit ${max_h}h): the daily timer is not running or is failing. Fix: ./scripts/backup.sh   then   ./scripts/backup-timer.sh status   and   journalctl -u travelmap-backup.service -n 30"
    fi
  fi
  if [ -z "${BACKUP_RCLONE_REMOTE:-}" ]; then
    warn "no off-site backup (BACKUP_RCLONE_REMOTE is empty): every backup lives on this one server, so a dead disk loses the data AND the backups. Fix: rclone config   then set BACKUP_RCLONE_REMOTE=<remote>:travelmap-backups in .env   then ./scripts/backup.sh   (docs/SELF-HOSTING.md 'Backups and restore')"
  else
    ok "off-site copy configured (BACKUP_RCLONE_REMOTE is set; backup.sh copies every backup there before rotating)"
  fi
  # OPS-02: the same checks backup.sh makes before writing anything, so a broken setting shows here before the
  # nightly run fails. Prints the file's path (public keys only), never its content.
  local rcp="${BACKUP_AGE_RECIPIENTS_FILE:-}"
  if [ -z "$rcp" ]; then
    warn "backups are NOT encrypted (BACKUP_AGE_RECIPIENTS_FILE is empty): each one holds a plaintext copy of .env and the personal data, and backup.sh refuses to copy it off-site. Fix: docs/security/backups-cifrados.md steps 1 and 2, then ./scripts/backup.sh --dry-run"
  elif [ ! -f "$rcp" ] || [ ! -r "$rcp" ]; then
    warn "BACKUP_AGE_RECIPIENTS_FILE=$rcp is not a readable file: backup.sh makes NO backup until it is. Fix: docs/security/backups-cifrados.md step 2, then ./scripts/backup.sh --dry-run"
  elif grep -q 'AGE-SECRET-KEY-' "$rcp"; then
    warn "BACKUP_AGE_RECIPIENTS_FILE=$rcp holds an age PRIVATE key: backup.sh makes NO backup, and the key must not be on this server. Fix: delete the file, keep the private key offline, put only the public key (age1...) in a new file"
  elif ! grep -qE '^[[:space:]]*(age1[0-9a-z]+|ssh-(ed25519|rsa) )' "$rcp"; then
    warn "BACKUP_AGE_RECIPIENTS_FILE=$rcp holds no age public key (a line starting with age1...): backup.sh makes NO backup until it does"
  else
    ok "backups encrypted with age (BACKUP_AGE_RECIPIENTS_FILE holds a public key)"
  fi
}
