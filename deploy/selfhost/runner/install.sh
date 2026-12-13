#!/usr/bin/env bash
# Install a GitHub Actions self-hosted runner for this repository on the server, isolated from
# the production stack. Idempotent: run it again to upgrade or to re-register.
#
#   sudo RUNNER_TOKEN=<registration token> ./install.sh
#
# Get the token in GitHub: repository Settings > Actions > Runners > New self-hosted runner
# (valid one hour). It is read from the environment only: it is never printed, never written
# to a file and never put on a command line (the runner reads ACTIONS_RUNNER_INPUT_TOKEN).
# Without RUNNER_TOKEN the runner is installed but not (re-)registered.
#
# Settings (environment):
#   RUNNER_REPO_URL   default https://github.com/manudubo/tplan (a repository, never an org)
#   RUNNER_USER       default gh-runner (created, no sudo, not in the docker group)
#   RUNNER_INSTANCE   empty (default) or a short name, e.g. light, for an additional runner on this host
#   RUNNER_LABELS     default travelmap-ci (travelmap-<instance> for an instance)
#   RUNNER_NAME       default <hostname>-travelmap
#   RUNNER_EPHEMERAL  1 = deregister after one job (see docs/SELF-HOSTED-RUNNER.md)
#   RUNNER_VERSION / RUNNER_SHA256   runner release and the SHA-256 of its linux-x64 tarball
#   PROD_DIR          production kit folder to hide from the runner (default: this kit's folder)
#   DRY_RUN=1         print what would be done
#
# Playwright browsers need system libraries (root, apt); they are installed here, once, so the
# workflows never need sudo.
set -euo pipefail
# shellcheck source=SCRIPTDIR/../scripts/lib/common.sh
. "$(dirname "${BASH_SOURCE[0]}")/../scripts/lib/common.sh"

RUNNER_REPO_URL="${RUNNER_REPO_URL:-https://github.com/manudubo/tplan}"
RUNNER_USER="${RUNNER_USER:-gh-runner}"
# A second (third...) runner on the same host, e.g. RUNNER_INSTANCE=light: own directory, service, name and label
# (travelmap-light), same user and same rootless Docker. Empty = the original single runner.
RUNNER_INSTANCE="${RUNNER_INSTANCE:-}"
RUNNER_LABELS="${RUNNER_LABELS:-travelmap-${RUNNER_INSTANCE:-ci}}"
RUNNER_NAME="${RUNNER_NAME:-$(hostname -s 2>/dev/null || echo host)-travelmap${RUNNER_INSTANCE:+-$RUNNER_INSTANCE}}"
RUNNER_EPHEMERAL="${RUNNER_EPHEMERAL:-0}"
# Pinned release. Update both together, taking the hash from the release notes of
# https://github.com/actions/runner/releases (the "SHA-256 Checksums" section).
# Playwright ships no browser builds for the newest Ubuntu releases (26.04: "does not support chromium on
# ubuntu26.04-x64"); the previous LTS builds run there. Set to empty to use the host's own platform.
PLAYWRIGHT_PLATFORM="${PLAYWRIGHT_PLATFORM-ubuntu24.04-x64}"
# Private directory with the Ubuntu 24.04 ICU 74 / libxml2.so.2 that Playwright's WebKit links against.
COMPAT_DIR="${COMPAT_DIR:-/opt/playwright-compat}"
RUNNER_VERSION="${RUNNER_VERSION:-2.338.0}"
RUNNER_SHA256="${RUNNER_SHA256:-af4b794c1bc41d73d40535e3fe092a39f9679cd8d965954c2aca25a05ca41d32}"
PROD_DIR="${PROD_DIR:-$SELFHOST_DIR}"
UNIT_DIR="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
NEEDRESTART_CONF_DIR="${NEEDRESTART_CONF_DIR:-/etc/needrestart/conf.d}"
# Units for the runner user's own systemd (--user): copied from user-units/, @UID@ filled in.
USER_UNITS_SRC="$(dirname "${BASH_SOURCE[0]}")/user-units"
USER_UNITS=(diag-keep.service diag-keep.timer docker-tidy.service docker-tidy.timer)
USER_TIMERS=(diag-keep.timer docker-tidy.timer)
USER_UNIT_DIR="${USER_UNIT_DIR:-}"  # default /home/$RUNNER_USER/.config/systemd/user
SERVICE="travelmap-runner${RUNNER_INSTANCE:+-$RUNNER_INSTANCE}.service"

# Fail closed on anything that could end up in a path, a unit file or a shell.
validate_inputs() {
  [[ "$RUNNER_USER" =~ ^[a-z_][a-z0-9_-]{0,30}$ ]] || die "RUNNER_USER must be a plain user name."
  [ "$RUNNER_USER" != root ] || die "RUNNER_USER must not be root."
  [[ "$PLAYWRIGHT_PLATFORM" =~ ^([a-z0-9._-]+)?$ ]] || die "PLAYWRIGHT_PLATFORM must look like ubuntu24.04-x64 (or be empty)."
  [[ "$COMPAT_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "COMPAT_DIR must be a plain absolute path."
  [[ "$NEEDRESTART_CONF_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "NEEDRESTART_CONF_DIR must be a plain absolute path."
  [[ "$USER_UNIT_DIR" =~ ^(/[A-Za-z0-9._/-]+)?$ ]] || die "USER_UNIT_DIR must be a plain absolute path."
  [[ "$RUNNER_INSTANCE" =~ ^([a-z0-9]+)?$ ]] || die "RUNNER_INSTANCE: lowercase letters and digits only."
  [[ "$RUNNER_LABELS" =~ ^[A-Za-z0-9._,-]+$ ]] || die "RUNNER_LABELS: letters, digits, . _ - and commas only."
  [[ "$RUNNER_NAME" =~ ^[A-Za-z0-9._-]+$ ]] || die "RUNNER_NAME: letters, digits, . _ - only."
  [[ "$RUNNER_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "RUNNER_VERSION must look like 2.338.0."
  [[ "$RUNNER_SHA256" =~ ^[0-9a-f]{64}$ ]] || die "RUNNER_SHA256 must be 64 lowercase hex digits."
  [[ "$RUNNER_REPO_URL" =~ ^https://github\.com/[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]] \
    || die "RUNNER_REPO_URL must be https://github.com/<owner>/<repo>: a runner registered on an org or enterprise would serve every repository."
  case "$RUNNER_EPHEMERAL" in 0|1) ;; *) die "RUNNER_EPHEMERAL must be 0 or 1." ;; esac
}

# verify_sha256 FILE EXPECTED: die (and delete the file) when it does not match.
verify_sha256() {
  local file="$1" expected="$2" actual
  actual="$(sha256sum "$file" | cut -d' ' -f1)"
  if [ "$actual" != "$expected" ]; then
    rm -f "$file"
    die "Checksum mismatch for $(basename "$file"): expected $expected, got $actual. Nothing was installed."
  fi
}

# Render the unit (the production folder is protected by permissions, see the unit's comment).
render_unit() {
  local uid="$1" dir="$2"
  sed -e "s#@PW_PLATFORM@#$PLAYWRIGHT_PLATFORM#g" -e "s#@UID@#$uid#g" -e "s#@USER@#$RUNNER_USER#g" -e "s#@RUNNER_DIR@#$dir#g" \
      "$(dirname "${BASH_SOURCE[0]}")/travelmap-runner.service"
}

preflight() {
  [ "$DRY_RUN" = 1 ] || [ "$(id -u)" = 0 ] || die "Run as root: sudo ./install.sh"
  [ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || die "Only linux x86_64 is supported here."
  command -v systemctl > /dev/null || die "systemd is required."
  command -v dockerd-rootless-setuptool.sh > /dev/null || [ "$DRY_RUN" = 1 ] \
    || die "Rootless Docker is missing. Install the docker-ce-rootless-extras package (Docker's apt repository), then run again."
}

install_packages() {
  step "System packages (build tools the workflows expect, rootless Docker prerequisites)"
  run apt-get update
  run apt-get install -y --no-install-recommends curl ca-certificates git jq unzip xz-utils \
    shellcheck uidmap dbus-user-session slirp4netns
  # Browsers' system libraries (what `playwright install --with-deps` would do as root, but resolving the
  # package names that were renamed on newer Ubuntu releases).
  run env "PLAYWRIGHT_PLATFORM=$PLAYWRIGHT_PLATFORM" bash "$(dirname "${BASH_SOURCE[0]}")/playwright-deps.sh" \
    || warn "Playwright libraries not fully installed: browser jobs may fail, see docs/SELF-HOSTED-RUNNER.md."
  # A JDK and pg_dump 16 (GitHub-hosted runners ship both; the backend tests need them).
  run bash "$(dirname "${BASH_SOURCE[0]}")/ci-tools.sh" \
    || warn "ci-tools.sh failed: the e-mail rendering and upgrade-path backend tests need java and pg_dump 16."
  # WebKit's own ICU 74 / libxml2.so.2 (not in Ubuntu 26.04), kept in a private directory.
  run env "COMPAT_DIR=$COMPAT_DIR" bash "$(dirname "${BASH_SOURCE[0]}")/webkit-compat-libs.sh" \
    || warn "webkit-compat-libs.sh failed: the e2e-webkit job needs those libraries."
}

create_user() {
  step "Unprivileged user $RUNNER_USER"
  if id "$RUNNER_USER" > /dev/null 2>&1; then
    ok "$RUNNER_USER exists"
  else
    run useradd --create-home --shell /bin/bash --user-group "$RUNNER_USER"
    run passwd --lock "$RUNNER_USER"
  fi
  # No sudo and no docker group: the docker group is root on the host.
  if [ "$DRY_RUN" != 1 ]; then
    ! id -nG "$RUNNER_USER" | tr ' ' '\n' | grep -Eqx 'docker|sudo|wheel|adm' \
      || die "$RUNNER_USER is in the docker/sudo/wheel/adm group: it could read the production stack. Remove it."
  fi
}

# The production .env must be unreadable for the runner user (checked, not assumed).
check_isolation() {
  step "Isolation check"
  [ "$DRY_RUN" = 1 ] && return 0
  local f
  for f in "$PROD_DIR/.env" /var/run/docker.sock; do
    [ -e "$f" ] || continue
    if runuser -u "$RUNNER_USER" -- test -r "$f"; then
      die "$RUNNER_USER can read $f. Fix: chmod 600 the file, and keep the user out of the docker group."
    fi
  done
  ok "$RUNNER_USER cannot read $PROD_DIR/.env or the host Docker socket"
}

setup_rootless_docker() {
  step "Rootless Docker for $RUNNER_USER (own daemon, own networks, not the production one)"
  run loginctl enable-linger "$RUNNER_USER"
  [ "$DRY_RUN" = 1 ] && return 0
  local uid rt
  uid="$(id -u "$RUNNER_USER")"
  rt="/run/user/$uid"
  local i=0
  while [ ! -d "$rt" ] && [ "$i" -lt 30 ]; do sleep 1; i=$((i + 1)); done
  [ -d "$rt" ] || die "$rt did not appear (systemd --user for $RUNNER_USER)."
  runuser -u "$RUNNER_USER" -- env XDG_RUNTIME_DIR="$rt" DBUS_SESSION_BUS_ADDRESS="unix:path=$rt/bus" \
    dockerd-rootless-setuptool.sh install
}

download_runner() {
  local dir="$1" tmp tgz
  step "GitHub Actions runner $RUNNER_VERSION"
  if [ -x "$dir/run.sh" ] && [ "$(cat "$dir/.runner-version" 2> /dev/null)" = "$RUNNER_VERSION" ]; then
    ok "already at $RUNNER_VERSION"
    return 0
  fi
  [ "$DRY_RUN" = 1 ] && { run curl -fsSL -o runner.tar.gz "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/actions-runner-linux-x64-$RUNNER_VERSION.tar.gz"; return 0; }
  tmp="$(mktemp -d)"
  tgz="$tmp/runner.tar.gz"
  # shellcheck disable=SC2064  # expand now: $tmp is a local
  trap "rm -rf '$tmp'" RETURN
  curl -fsSL -o "$tgz" "https://github.com/actions/runner/releases/download/v$RUNNER_VERSION/actions-runner-linux-x64-$RUNNER_VERSION.tar.gz"
  verify_sha256 "$tgz" "$RUNNER_SHA256"
  install -d -o "$RUNNER_USER" -g "$RUNNER_USER" -m 700 "$dir"
  tar -xzf "$tgz" -C "$dir"
  chown -R "$RUNNER_USER:$RUNNER_USER" "$dir"
  printf '%s\n' "$RUNNER_VERSION" > "$dir/.runner-version"
}

register_runner() {
  local dir="$1" ephemeral=()
  step "Registering with $RUNNER_REPO_URL (labels: $RUNNER_LABELS)"
  if [ -z "${RUNNER_TOKEN:-}" ]; then
    warn "RUNNER_TOKEN not set: not registering."
    return 0
  fi
  [ "$RUNNER_EPHEMERAL" = 1 ] && ephemeral=(--ephemeral)
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] $dir/config.sh --unattended --replace --url $RUNNER_REPO_URL --labels $RUNNER_LABELS --name $RUNNER_NAME ${ephemeral[*]:-} (token from the environment)"
    return 0
  fi
  # The token reaches config.sh through the environment (runuser -m keeps it), not through argv.
  ACTIONS_RUNNER_INPUT_TOKEN="$RUNNER_TOKEN" HOME="/home/$RUNNER_USER" \
    runuser -m -u "$RUNNER_USER" -- "$dir/config.sh" --unattended --replace \
      --url "$RUNNER_REPO_URL" --labels "$RUNNER_LABELS" --name "$RUNNER_NAME" \
      --work _work "${ephemeral[@]}" > /dev/null
  unset RUNNER_TOKEN
  ok "registered as $RUNNER_NAME"
}

# The nightly unattended-upgrade runs needrestart, which restarts every service that uses an upgraded library,
# the runner units included, and a restart kills the job that is running (seen on 2026-10-23 05:10 UTC after a
# zlib update: test-scripts died with "The runner has received a shutdown signal"). The runners are restarted by
# hand while idle instead; the packages themselves are still upgraded.
render_needrestart_conf() {
  cat <<'EOF'
# TravelMap CI runners (deploy/selfhost/runner/install.sh): never restart them automatically, a restart kills
# the job that is running. Restart by hand while idle: systemctl restart 'travelmap-runner*'
$nrconf{override_rc}{qr(^travelmap-runner)} = 0;
EOF
}

protect_from_needrestart() {
  local file="$NEEDRESTART_CONF_DIR/50-travelmap-runner.conf"
  step "needrestart: keep the runners out of the automatic restarts"
  if [ "$DRY_RUN" = 1 ]; then
    say "--- $file"; render_needrestart_conf
    return 0
  fi
  if [ ! -d "$(dirname "$NEEDRESTART_CONF_DIR")" ]; then
    ok "needrestart is not installed: nothing to configure"
    return 0
  fi
  mkdir -p "$NEEDRESTART_CONF_DIR"
  render_needrestart_conf > "$file"
  chmod 644 "$file"
  ok "$file written"
}

# After a reboot the unit can start before the user's own Docker (a systemd --user service inside user@UID.service)
# has created its socket, and the first jobs would find no Docker. This drop-in waits for the socket, 60 s at most
# (if it never shows up the unit fails and Restart=on-failure tries again). It lives next to the instance's unit.
render_wait_dropin() {
  local uid="$1"
  cat <<EOF
[Service]
# Wait for $RUNNER_USER's rootless Docker socket after a reboot (user service inside user@$uid.service).
ExecStartPre=/usr/bin/timeout 60 /bin/sh -c 'until [ -S /run/user/$uid/docker.sock ]; do sleep 1; done'
EOF
}

install_wait_dropin() {
  local uid=0 dir="$UNIT_DIR/$SERVICE.d" file
  file="$dir/10-wait-rootless-docker.conf"
  step "systemd drop-in: $SERVICE waits for the rootless Docker socket"
  if [ "$DRY_RUN" = 1 ]; then
    say "--- $file"; render_wait_dropin "$uid"
    return 0
  fi
  uid="$(id -u "$RUNNER_USER")"
  mkdir -p "$dir"
  render_wait_dropin "$uid" > "$file"
  chmod 644 "$file"
  ok "$file written"
}

# The unit empties _work and _diag on every start (ExecStartPre), so a restart of the runner wipes the logs of the
# job that failed just before it (the failures of 2026-10-23 morning were lost that way). A timer of the runner user
# (systemd --user, lingering is already on for rootless Docker) copies the _diag logs to ~/diag-keep every 10 minutes
# and deletes copies older than 7 days there; it touches nothing outside ~/diag-keep.
#
# The CI also leaves things behind in the rootless Docker (the real-stack job: 58 empty volumes, 2.9 GB in one day).
# docker-tidy runs hourly but acts only when no job is running (no Runner.Worker; the bracket in the pattern keeps
# pgrep from matching its own sh -c) and at most once a week (a stamp in its state directory): the CI is busy most of
# the working day, so a fixed time of the week never found it idle. It prunes unused volumes, dangling images and the
# build cache of that daemon only, never images in use and never the host's Docker.
render_user_unit() { sed -e "s#@UID@#$2#g" "$USER_UNITS_SRC/$1"; }

# write_user_units UID DEST [OWNER]: every unit of USER_UNITS, rendered, mode 644.
write_user_units() {
  local uid="$1" dest="$2" owner="${3:-}" f
  if [ -n "$owner" ]; then install -d -o "$owner" -g "$owner" -m 755 "$dest"; else install -d -m 755 "$dest"; fi
  for f in "${USER_UNITS[@]}"; do
    render_user_unit "$f" "$uid" > "$dest/$f"
    chmod 644 "$dest/$f"
    if [ -n "$owner" ]; then chown "$owner:$owner" "$dest/$f"; fi
  done
}

install_user_timers() {
  local uid home="/home/$RUNNER_USER" dest f
  dest="${USER_UNIT_DIR:-$home/.config/systemd/user}"
  step "systemd --user timers of $RUNNER_USER (${USER_TIMERS[*]})"
  if [ "$DRY_RUN" = 1 ]; then
    for f in "${USER_UNITS[@]}"; do say "--- $dest/$f"; render_user_unit "$f" 0; done
    return 0
  fi
  uid="$(id -u "$RUNNER_USER")"
  install -d -o "$RUNNER_USER" -g "$RUNNER_USER" -m 755 "$home/.config" "$home/.config/systemd"
  write_user_units "$uid" "$dest" "$RUNNER_USER"
  runuser -u "$RUNNER_USER" -- env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user daemon-reload
  runuser -u "$RUNNER_USER" -- env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user enable --now "${USER_TIMERS[@]}"
  ok "${USER_TIMERS[*]} enabled for $RUNNER_USER"
}

install_service() {
  local dir="$1" uid unit
  step "systemd unit $SERVICE"
  if [ "$DRY_RUN" = 1 ]; then
    uid=0
    say "--- $UNIT_DIR/$SERVICE"; render_unit "$uid" "$dir"
    return 0
  fi
  uid="$(id -u "$RUNNER_USER")"
  unit="$UNIT_DIR/$SERVICE"
  render_unit "$uid" "$dir" > "$unit"
  chmod 644 "$unit"
  systemctl daemon-reload
  if [ -f "$dir/.runner" ]; then
    systemctl enable --now "$SERVICE"
  else
    warn "Not registered yet: the service is installed but not started. Run again with RUNNER_TOKEN."
  fi
}

main() {
  validate_inputs
  preflight
  local dir="/home/$RUNNER_USER/actions-runner${RUNNER_INSTANCE:+-$RUNNER_INSTANCE}"
  install_packages
  create_user
  check_isolation
  setup_rootless_docker
  download_runner "$dir"
  register_runner "$dir"
  install_wait_dropin
  install_service "$dir"
  install_user_timers
  protect_from_needrestart
  local var=RUNNER
  [ -z "$RUNNER_INSTANCE" ] || var="RUNNER_${RUNNER_INSTANCE^^}"
  ok "Done. In GitHub set the repository variable $var to: [\"self-hosted\",\"linux\",\"x64\",\"$RUNNER_LABELS\"] (rollback: delete the variable). Read docs/SELF-HOSTED-RUNNER.md first."
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
