#!/usr/bin/env bash
# Tests for deploy/selfhost/runner/{install,uninstall}.sh: input validation, checksum
# verification, token hygiene, unit hardening. Dry-run and sourced functions only: no root,
# no systemd, no network.
#
#   bash deploy/selfhost/tests/runner.test.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DIR="$HERE/../runner"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export NO_COLOR=1
# Hermetic: a user that exists on no host. With the default gh-runner, a machine that already runs the
# runner (the self-hosted CI itself) takes the "already installed" branch and skips what is asserted below.
export RUNNER_USER=kit-test-user
# GitHub-hosted runners export their own RUNNER_NAME ("GitHub Actions 1000002690", with spaces), which install.sh's
# validator rejects: unset it so the default (from the hostname) is what the tests exercise on any host.
unset RUNNER_NAME
pass=0; failn=0
t_ok() { printf 'ok   %s\n' "$1"; pass=$((pass + 1)); }
t_fail() { printf 'FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '     %s\n' "$2"; failn=$((failn + 1)); }
expect_eq() { if [ "$2" = "$3" ]; then t_ok "$1"; else t_fail "$1" "expected '$2', got '$3'"; fi; }
expect_has() { case "$3" in *"$2"*) t_ok "$1" ;; *) t_fail "$1" "missing '$2' in: $3" ;; esac; }
expect_not_has() { case "$3" in *"$2"*) t_fail "$1" "unexpected '$2' in: $3" ;; *) t_ok "$1" ;; esac; }

SECRET='AABBCC-registration-token-DO-NOT-PRINT'

# --- dry run: prints the plan, never the token, exits 0 without root ----------
out="$(DRY_RUN=1 RUNNER_TOKEN="$SECRET" bash "$DIR/install.sh" 2>&1)"; rc=$?
expect_eq "install dry-run exits 0" 0 "$rc"
expect_not_has "install dry-run never prints the token" "$SECRET" "$out"
expect_has "dry-run registers on the repository only" "--url https://github.com/manudubo/tplan" "$out"
expect_has "dry-run pins the checksum-verified download" "actions-runner-linux-x64-" "$out"
expect_has "dry-run enables lingering for rootless docker" "loginctl enable-linger kit-test-user" "$out"
expect_not_has "dry-run unit does not use InaccessiblePaths (ENOSYS on file creation, measured on the server)" "InaccessiblePaths=" "$out"
expect_not_has "dry-run unit does not set RestrictSUIDSGID (ENOSYS on file creation, bisected on the server)" "RestrictSUIDSGID=" "$out"
expect_has "dry-run unit kills the whole runner tree on stop" "KillMode=control-group" "$out"
expect_not_has "dry-run unit must not leave the listener behind (KillMode=process)" "KillMode=process" "$out"
expect_has "dry-run unit maps Playwright to the previous LTS builds" "PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64" "$out"
expect_has "dry-run installs browser libs through the renamed-package resolver" "playwright-deps.sh" "$out"
expect_has "dry-run unit sets NoNewPrivileges" "NoNewPrivileges=yes" "$out"
expect_has "dry-run unit points at the user's own docker socket" "DOCKER_HOST=unix:///run/user/" "$out"
expect_not_has "dry-run never uses the host docker socket" "/var/run/docker.sock" "$(sed -n '/\[Service\]/,$p' <<< "$out")"

out="$(DRY_RUN=1 RUNNER_EPHEMERAL=1 RUNNER_TOKEN="$SECRET" bash "$DIR/install.sh" 2>&1)"
expect_has "ephemeral flag is passed to the runner" "--ephemeral" "$out"

# --- input validation ---------------------------------------------------------
bad() { # name VAR value
  local o rc
  o="$(env DRY_RUN=1 "$2=$3" bash "$DIR/install.sh" 2>&1)"; rc=$?
  if [ "$rc" -ne 0 ]; then t_ok "rejects $1"; else t_fail "rejects $1" "$o"; fi
}
bad "root as runner user" RUNNER_USER root
bad "a user name with a path" RUNNER_USER '../x'
bad "an organisation URL" RUNNER_REPO_URL https://github.com/some-org
bad "a non-GitHub URL" RUNNER_REPO_URL https://evil.example/owner/repo
bad "a label with a space" RUNNER_LABELS 'a b'
bad "a malformed checksum" RUNNER_SHA256 abc
bad "a malformed version" RUNNER_VERSION '2.0; rm -rf /'
bad "a bad ephemeral flag" RUNNER_EPHEMERAL yes

if [ "$(id -u)" != 0 ]; then  # never run the real install from a test as root
  o="$(DRY_RUN=0 bash "$DIR/install.sh" 2>&1)"; rc=$?
  if [ "$rc" -ne 0 ]; then expect_has "refuses to run without root" "Run as root" "$o"
  else t_fail "refuses to run without root" "$o"; fi
fi

# --- needrestart: the nightly upgrade must not restart a runner behind a running job ------------------
expect_has "dry-run writes the needrestart override" 'override_rc}{qr(^travelmap-runner)} = 0;' "$out"
expect_has "dry-run names the needrestart file" "50-travelmap-runner.conf" "$out"
o="$(env DRY_RUN=1 NEEDRESTART_CONF_DIR='/etc/x; rm -rf /' bash "$DIR/install.sh" 2>&1)"; rc=$?
expect_eq "a needrestart directory with shell metacharacters is refused" 1 "$rc"
expect_has "and says why" "NEEDRESTART_CONF_DIR must be a plain absolute path" "$o"

# --- reboot: the runner waits for the rootless Docker socket ---------------------------------------
expect_has "dry-run writes the wait-for-socket drop-in next to the unit" "travelmap-runner.service.d/10-wait-rootless-docker.conf" "$out"
expect_has "the drop-in waits at most 60 s for the user's own socket" "ExecStartPre=/usr/bin/timeout 60 /bin/sh -c 'until [ -S /run/user/" "$out"

# --- the user's own timers: keep the runner logs the restarts wipe --------------------------------------
expect_has "dry-run installs the diag-keep timer for the runner user" "/home/kit-test-user/.config/systemd/user/diag-keep.timer" "$out"
expect_has "dry-run installs the docker-tidy timer for the runner user" "/home/kit-test-user/.config/systemd/user/docker-tidy.timer" "$out"
expect_has "dry-run enables nothing as root: the user's own systemd does it" "systemd --user timers of kit-test-user (diag-keep.timer docker-tidy.timer)" "$out"
o="$(env DRY_RUN=1 USER_UNIT_DIR='/x; rm -rf /' bash "$DIR/install.sh" 2>&1)"; rc=$?
expect_eq "a user unit directory with shell metacharacters is refused" 1 "$rc"

# --- checksum verification (functions sourced, nothing executed) --------------
# shellcheck source=/dev/null
. "$DIR/install.sh"
set +e  # the sourced script sets -e

# wait-for-socket drop-in: the exact text that runs on the server, rendered per user and uid, written once per instance
expect_eq "the drop-in is the file that runs on legion-server" "[Service]
# Wait for gh-runner's rootless Docker socket after a reboot (user service inside user@1002.service).
ExecStartPre=/usr/bin/timeout 60 /bin/sh -c 'until [ -S /run/user/1002/docker.sock ]; do sleep 1; done'" "$(RUNNER_USER=gh-runner render_wait_dropin 1002)"
# its ExecStartPre, run for real against a sandbox socket: returns at once when the socket exists, fails when it never does
sock="$WORK/rt/docker.sock"; mkdir -p "$WORK/rt"
cmd="$(RUNNER_USER=gh-runner render_wait_dropin 1002 | sed -n "s/^ExecStartPre=//p" | sed -e "s#/run/user/1002#$WORK/rt#" -e 's#timeout 60#timeout 2#')"
perl -MIO::Socket::UNIX -e 'IO::Socket::UNIX->new(Local => $ARGV[0], Listen => 1) or die' "$sock"
eval "$cmd" > /dev/null 2>&1; rc=$?
expect_eq "the wait returns at once when the socket exists" 0 "$rc"
rm -f "$sock"
eval "$cmd" > /dev/null 2>&1; rc=$?
expect_eq "the wait gives up (so the unit fails and is retried) when the socket never appears" 124 "$rc"
# written per instance, idempotent, world-readable
# shellcheck disable=SC2034  # read by the sourced install.sh functions
DRY_RUN=0
# shellcheck disable=SC2034  # read by the sourced install.sh functions
UNIT_DIR="$WORK/units"
# shellcheck disable=SC2034  # read by the sourced install.sh functions
SERVICE=travelmap-runner-light.service
# shellcheck disable=SC2329  # called by install_wait_dropin: the test user does not exist on the test host
id() { echo 1002; }
install_wait_dropin > /dev/null 2>&1; install_wait_dropin > /dev/null 2>&1
dd="$WORK/units/travelmap-runner-light.service.d/10-wait-rootless-docker.conf"
expect_eq "the drop-in lands next to the instance's unit (and rewriting it changes nothing)" 1 "$(grep -c 'user@1002.service' "$dd" 2> /dev/null || echo 0)"
expect_eq "the drop-in is world-readable, not writable" "644" "$(stat -c %a "$dd" 2> /dev/null)"
unset -f id

# user units: rendered into a sandbox, no placeholder left, world-readable
# shellcheck disable=SC2034  # read by the sourced install.sh functions
USER_UNITS_SRC="$DIR/user-units"
write_user_units 1002 "$WORK/uu" > /dev/null 2>&1; write_user_units 1002 "$WORK/uu" > /dev/null 2>&1
expect_eq "the four user units are written" "diag-keep.service diag-keep.timer docker-tidy.service docker-tidy.timer" "$(find "$WORK/uu" -type f -printf '%f\n' 2> /dev/null | sort | tr '\n' ' ' | sed 's/ $//')"
expect_eq "no placeholder is left in the rendered units" 0 "$(cat "$WORK"/uu/* 2> /dev/null | grep -c '@')"
expect_eq "the units are world-readable, not writable" "644" "$(stat -c %a "$WORK/uu/diag-keep.timer" 2> /dev/null)"
expect_has "the timer runs every 10 minutes, 2 minutes after boot" "OnUnitActiveSec=10min" "$(cat "$WORK/uu/diag-keep.timer")"
# diag-keep.service, run for real on a sandbox home: copies the _diag logs of every runner, keeps their dates,
# deletes only copies older than 7 days INSIDE diag-keep and nothing anywhere else
H="$WORK/home"
mkdir -p "$H/actions-runner/_diag" "$H/actions-runner-light/_diag" "$H/actions-runner/_work" "$H/diag-keep/actions-runner"
echo a > "$H/actions-runner/_diag/Worker_a.log"; echo b > "$H/actions-runner-light/_diag/Worker_b.log"
echo old > "$H/diag-keep/actions-runner/Worker_old.log"; touch -d '10 days ago' "$H/diag-keep/actions-runner/Worker_old.log"
echo outside > "$H/old-but-outside.log"; touch -d '10 days ago' "$H/old-but-outside.log"
echo work > "$H/actions-runner/_work/old-job.log"; touch -d '10 days ago' "$H/actions-runner/_work/old-job.log"
touch -d '2 days ago' "$H/actions-runner/_diag/Worker_a.log"
cmd="$(sed -n "s/^ExecStart=\/bin\/sh -c '\(.*\)'\$/\1/p" "$WORK/uu/diag-keep.service" | sed "s#%h#$H#g")"
sh -c "$cmd"; rc=$?
expect_eq "diag-keep exits 0" 0 "$rc"
expect_eq "it copies the _diag logs of the main runner" "a" "$(cat "$H/diag-keep/actions-runner/Worker_a.log" 2> /dev/null)"
expect_eq "it copies the _diag logs of the light runner" "b" "$(cat "$H/diag-keep/actions-runner-light/Worker_b.log" 2> /dev/null)"
expect_eq "the copy keeps the log's date (cp -p)" "$(stat -c %Y "$H/actions-runner/_diag/Worker_a.log")" "$(stat -c %Y "$H/diag-keep/actions-runner/Worker_a.log" 2> /dev/null)"
[ ! -e "$H/diag-keep/actions-runner/Worker_old.log" ] && t_ok "copies older than 7 days are deleted" || t_fail "copies older than 7 days are deleted"
[ -e "$H/old-but-outside.log" ] && [ -e "$H/actions-runner/_work/old-job.log" ] && t_ok "nothing outside ~/diag-keep is deleted (not the home, not _work)" || t_fail "nothing outside ~/diag-keep is deleted"
sh -c "$cmd"; rc=$?
expect_eq "running it again is harmless (idempotent)" 0 "$rc"

# docker-tidy: it points at the user's own Docker, and its ExecStart is run for real against a fake docker and pgrep
expect_has "docker-tidy talks to the runner user's own Docker socket" "DOCKER_HOST=unix:///run/user/1002/docker.sock" "$(cat "$WORK/uu/docker-tidy.service")"
expect_not_has "docker-tidy never uses the host's Docker socket" "/var/run/docker.sock" "$(cat "$WORK/uu/docker-tidy.service")"
expect_has "docker-tidy only prunes: no -a, no system prune" "docker volume prune -f && docker image prune -f && docker builder prune -f" "$(cat "$WORK/uu/docker-tidy.service")"
expect_not_has "docker-tidy never prunes images in use or the host" "system prune" "$(cat "$WORK/uu/docker-tidy.service")"
expect_has "docker-tidy hourly timer" "OnCalendar=hourly" "$(cat "$WORK/uu/docker-tidy.timer")"
TB="$WORK/tidy"; mkdir -p "$TB/bin" "$TB/state/docker-tidy"
printf '#!/bin/sh\necho "$*" >> "%s/calls.log"\n' "$TB" > "$TB/bin/docker"
# shellcheck disable=SC2016  # the fake's own text, expanded when the fake runs
printf '#!/bin/sh\n[ "$FAKE_BUSY" = 1 ]\n' > "$TB/bin/pgrep"
chmod +x "$TB/bin/docker" "$TB/bin/pgrep"
# what systemd passes to sh: %S expanded, $$ turned into $
tcmd="$(sed -n "s/^ExecStart=\/bin\/sh -c '\(.*\)'\$/\1/p" "$WORK/uu/docker-tidy.service" | sed -e 's/\$\$/$/g' -e "s#%S#$TB/state#g")"
tidy() { : > "$TB/calls.log"; env PATH="$TB/bin:$PATH" FAKE_BUSY="$1" sh -c "$tcmd" 2> /dev/null; }
rm -f "$TB/state/docker-tidy/stamp"; o="$(tidy 1)"
expect_has "docker-tidy skips while a job runs" "CI job running: skipped" "$o"
expect_eq "  and calls docker not at all" 0 "$(grep -c . "$TB/calls.log")"
o="$(tidy 0)"
expect_eq "docker-tidy prunes volumes, images and build cache when no job runs" "volume prune -f|image prune -f|builder prune -f|system df" "$(paste -sd'|' "$TB/calls.log")"
[ -e "$TB/state/docker-tidy/stamp" ] && t_ok "  and leaves the weekly stamp" || t_fail "  and leaves the weekly stamp"
o="$(tidy 0)"
expect_has "docker-tidy does not repeat within the week" "tidied less than 6 days ago: skipped" "$o"
expect_eq "  and calls docker not at all" 0 "$(grep -c . "$TB/calls.log")"
touch -d '8 days ago' "$TB/state/docker-tidy/stamp"; tidy 0 > /dev/null
expect_eq "docker-tidy runs again once the stamp is a week old" 4 "$(grep -c . "$TB/calls.log")"
# why the unit says "[R]unner.Worker": inside sh -c, pgrep -f finds the shell that carries the pattern in its own
# command line (the first version never saw the CI idle for that reason)
# (the token is made up now and travels in the environment: no command line anywhere contains it)
cat > "$TB/selfmatch.sh" << 'SELF'
sh -c "pgrep -f '$TOK' > /dev/null; echo \$?"
sh -c "pgrep -f '$TOKB' > /dev/null; echo \$?"
SELF
tok="tidyprobe-$$-$RANDOM"
expect_eq "a plain pgrep -f pattern matches its own sh -c; the bracketed one does not" "0 1" "$(TOK="$tok" TOKB="[${tok:0:1}]${tok:1}" bash "$TB/selfmatch.sh" | paste -sd' ')"

# needrestart file: written when needrestart exists (its directory), idempotent, skipped otherwise
# shellcheck disable=SC2034  # read by the sourced install.sh functions
DRY_RUN=0
mkdir -p "$WORK/etc-nr"
# shellcheck disable=SC2034  # read by the sourced install.sh functions
NEEDRESTART_CONF_DIR="$WORK/etc-nr/conf.d"
protect_from_needrestart > /dev/null 2>&1; protect_from_needrestart > /dev/null 2>&1
nr="$WORK/etc-nr/conf.d/50-travelmap-runner.conf"
expect_eq "the needrestart file is written (and rewriting it changes nothing)" 1 "$(grep -c 'override_rc' "$nr" 2> /dev/null || echo 0)"
expect_eq "the needrestart file is world-readable, not writable" "644" "$(stat -c %a "$nr" 2> /dev/null)"
# shellcheck disable=SC2034  # read by the sourced install.sh functions
NEEDRESTART_CONF_DIR="$WORK/no-needrestart/conf.d"
protect_from_needrestart > /dev/null 2>&1
[ -e "$WORK/no-needrestart" ] && t_fail "no needrestart installed: nothing is created" || t_ok "no needrestart installed: nothing is created"
# the pattern matches both runner units and nothing else
for u in travelmap-runner.service travelmap-runner-light.service; do
  perl -e 'exit(($ARGV[0] =~ qr(^travelmap-runner)) ? 0 : 1)' "$u" && t_ok "pattern matches $u" || t_fail "pattern matches $u"
done
perl -e 'exit(($ARGV[0] =~ qr(^travelmap-runner)) ? 1 : 0)' docker.service && t_ok "pattern leaves docker.service alone" || t_fail "pattern leaves docker.service alone"
printf 'payload' > "$WORK/runner.tar.gz"
good="$(sha256sum "$WORK/runner.tar.gz" | cut -d' ' -f1)"
( verify_sha256 "$WORK/runner.tar.gz" "$good" ) > /dev/null 2>&1; rc=$?
expect_eq "matching checksum passes" 0 "$rc"
( verify_sha256 "$WORK/runner.tar.gz" "$(printf '0%.0s' {1..64})" ) > /dev/null 2>&1; rc=$?
if [ "$rc" -ne 0 ]; then t_ok "wrong checksum aborts"; else t_fail "wrong checksum aborts"; fi
[ ! -e "$WORK/runner.tar.gz" ] && t_ok "wrong checksum deletes the download" || t_fail "wrong checksum deletes the download"

# --- uninstall ----------------------------------------------------------------
out="$(DRY_RUN=1 PURGE_USER=1 RUNNER_REMOVE_TOKEN="$SECRET" bash "$DIR/uninstall.sh" 2>&1)"; rc=$?
expect_eq "uninstall dry-run exits 0" 0 "$rc"
expect_not_has "uninstall never prints the token" "$SECRET" "$out"
expect_has "uninstall stops the service" "systemctl disable --now travelmap-runner.service" "$out"
expect_has "uninstall can remove the user" "userdel --remove kit-test-user" "$out"
expect_has "uninstall removes the wait-for-socket drop-in" "10-wait-rootless-docker.conf" "$out"
expect_has "uninstall with PURGE_USER stops the user's timers before removing it" "systemctl --user disable --now diag-keep.timer" "$out"
o="$(DRY_RUN=1 RUNNER_USER=root bash "$DIR/uninstall.sh" 2>&1)"; rc=$?
if [ "$rc" -ne 0 ]; then t_ok "uninstall rejects root as the user"; else t_fail "uninstall rejects root as the user" "$o"; fi

# --- static guards: the token is never traced, stored or put on a command line ----
src="$(cat "$DIR/install.sh" "$DIR/uninstall.sh")"
expect_not_has "no --token on any command line" "--token" "$src"
if grep -Eq 'set -[a-z]*x|xtrace' "$DIR/install.sh" "$DIR/uninstall.sh"; then t_fail "no shell tracing"; else t_ok "no shell tracing"; fi
expect_has "token goes through ACTIONS_RUNNER_INPUT_TOKEN" "ACTIONS_RUNNER_INPUT_TOKEN" "$src"
expect_not_has "no sudo group for the runner" "usermod -aG docker" "$src"

# --- playwright-deps.sh: renamed packages resolve to their newest family member -------------------
TD="$WORK/pw"; mkdir -p "$TD"
printf '%s\n' libasound2t64 libicu74 libavcodec60 libvpx9 libx264-164 libxml2 libgone7 > "$TD/want"
cat > "$TD/apt-cache" <<'FAKE'
#!/usr/bin/env bash
case "$1" in
  policy) case "$2" in
    libnss3|xvfb|fonts-noto-color-emoji|libasound2t64|libicu78|libavcodec62|libvpx12|libx264-165|libxml2-16) printf '%s:\n  Installed: (none)\n  Candidate: 1.0\n' "$2" ;;
    # known only by reference: apt prints the stanza with no candidate (and `show` would succeed)
    libavcodec60|libxml2) printf '%s:\n  Installed: (none)\n  Candidate: (none)\n' "$2" ;;
    *) ;;
    esac; exit 0 ;;
  show) exit 0 ;;
  search) re="${3}"
    for n in libicu78 libavcodec62 libavcodec-extra62 libvpx12 libx264-165 libxml2-16 libxml2-dev libxml2-utils; do
      [[ "$n" =~ $re ]] && echo "$n - fake"
    done; exit 0 ;;
esac
FAKE
chmod +x "$TD/apt-cache"
got="$(PLAYWRIGHT_DEPS_FILE="$TD/want" APT_CACHE="$TD/apt-cache" bash "$DIR/playwright-deps.sh" --print 2> "$TD/err")"
expect_eq "resolver keeps a package that exists and renames the others" "libasound2t64 libavcodec62 libicu78 libvpx12 libx264-165 libxml2-16" "$(tr '\n' ' ' <<< "$got" | xargs -n1 | sort | xargs)"
expect_has "resolver reports each mapping" "[MAP] libicu74 -> libicu78" "$(cat "$TD/err")"
expect_has "resolver warns about a package with no family" "no package for libgone7" "$(cat "$TD/err")"
expect_not_has "resolver never picks -dev or -extra variants" "libxml2-dev" "$got"
PLAYWRIGHT_DEPS_FILE=/dev/null APT_CACHE="$TD/apt-cache" bash "$DIR/playwright-deps.sh" --print > /dev/null 2>&1; rc=$?
expect_eq "an empty list is an error, not a silent no-op" "1" "$rc"

# The 1.60 layout: the table lives inside coreBundle.js (nested braces included).
mkdir -p "$TD/core/node_modules/playwright-core/lib"
cat > "$TD/core/node_modules/playwright-core/lib/coreBundle.js" <<'BUNDLE'
var other = { "ubuntu22.04-x64": { tools: ["old"], chromium: ["libold"] } };
var deps = {
  "ubuntu24.04-x64": {
    tools: ["xvfb", "fonts-noto-color-emoji"],
    chromium: ["libnss3"],
    firefox: ["libgtk-3-0t64"],
    webkit: ["libicu74"],
    lib2package: { "libnss3.so": "libnss3", "x": { "y": "z" } }
  },
  "ubuntu26.04-x64": { tools: ["new"] }
};
BUNDLE
got="$(PLAYWRIGHT_CORE_PREFIX="$TD/core" APT_CACHE="$TD/apt-cache" PLAYWRIGHT_BROWSERS="chromium webkit" bash "$DIR/playwright-deps.sh" --print 2> /dev/null | tr '\n' ' ' | xargs -n1 | sort | xargs)"
expect_eq "reads the platform table out of coreBundle.js (and only the chosen browsers)" "fonts-noto-color-emoji libicu78 libnss3 xvfb" "$got"

expect_has "resolver installs unattended (no debconf or needrestart prompt)" "DEBIAN_FRONTEND=noninteractive" "$(cat "$DIR/playwright-deps.sh")"

# --- ci-tools.sh: the tools GitHub-hosted runners ship (java, pg_dump 16) ---------------------------
inst="$(DRY_RUN=1 RUNNER_TOKEN="$SECRET" bash "$DIR/install.sh" 2>&1)"
expect_has "install runs the CI tools step" "ci-tools.sh" "$inst"
tools="$(DRY_RUN=1 CI_TOOLS_CODENAME=resolute bash "$DIR/ci-tools.sh" 2>&1)"; rc=$?
expect_eq "ci-tools dry-run exits 0" "0" "$rc"
expect_has "ci-tools pins the repository key's fingerprint" "B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8" "$tools"
expect_has "ci-tools gives the repository a low pin (never replaces system packages)" "Pin-Priority: 100" "$tools"
expect_has "ci-tools installs pg_dump 16" "postgresql-client-16" "$tools"
expect_has "ci-tools installs a JDK" "default-jdk-headless" "$tools"
expect_has "ci-tools uses the host's codename" "resolute-pgdg" "$tools"
o="$(DRY_RUN=1 CI_TOOLS_CODENAME='x; rm -rf /' bash "$DIR/ci-tools.sh" 2>&1)"; rc=$?
expect_eq "ci-tools refuses a malformed codename" "1" "$rc"

# --- webkit-compat-libs.sh: Playwright's WebKit needs ICU 74 and libxml2.so.2 (absent on Ubuntu 26.04) ---
expect_has "install runs the WebKit compatibility step" "webkit-compat-libs.sh" "$inst"
expect_not_has "the unit does not rely on LD_LIBRARY_PATH (WebKit launcher overrides it)" "LD_LIBRARY_PATH" "$inst"
wk="$(DRY_RUN=1 bash "$DIR/webkit-compat-libs.sh" 2>&1)"; rc=$?
expect_eq "webkit compat dry-run exits 0" "0" "$rc"
expect_has "webkit compat fetches the two noble packages" "libicu74 libxml2" "$wk"
expect_has "webkit compat never installs with dpkg -i" "no dpkg -i" "$wk"
expect_has "webkit compat registers the directory with ldconfig" "ldconfig" "$wk"
o="$(DRY_RUN=1 COMPAT_DIR='/opt/x; rm -rf /' bash "$DIR/webkit-compat-libs.sh" 2>&1)"; rc=$?
expect_eq "webkit compat refuses a malformed directory" "1" "$rc"
o="$(DRY_RUN=1 COMPAT_DIR='relative/dir' RUNNER_TOKEN="$SECRET" bash "$DIR/install.sh" 2>&1)"; rc=$?
expect_eq "install refuses a relative COMPAT_DIR" "1" "$rc"

# --- RUNNER_INSTANCE: a second runner on the same host ---------------------------------------------
li="$(DRY_RUN=1 RUNNER_INSTANCE=light RUNNER_TOKEN="$SECRET" bash "$DIR/install.sh" 2>&1)"; rc=$?
expect_eq "instance install dry-run exits 0" "0" "$rc"
expect_has "instance gets its own label" "labels: travelmap-light" "$li"
expect_has "instance gets its own service" "travelmap-runner-light.service" "$li"
expect_has "instance gets its own directory" "actions-runner-light" "$li"
expect_has "instance gets its own name" "-travelmap-light" "$li"
expect_not_has "instance never reuses the main service name" "systemd unit travelmap-runner.service" "$li"
expect_has "instance install names the right repository variable" "variable RUNNER_LIGHT to" "$li"
expect_has "the default install keeps the original label" "labels: travelmap-ci" "$inst"
o="$(DRY_RUN=1 RUNNER_INSTANCE='Bad Name' RUNNER_TOKEN="$SECRET" bash "$DIR/install.sh" 2>&1)"; rc=$?
expect_eq "instance name must be lowercase alphanumeric" "1" "$rc"
lu="$(DRY_RUN=1 RUNNER_INSTANCE=light RUNNER_REMOVE_TOKEN="$SECRET" bash "$DIR/uninstall.sh" 2>&1)"
expect_has "uninstall targets the instance's service" "travelmap-runner-light.service" "$lu"

# --- OPS-03: job-cleanup.sh wipes what a job leaves, prunes Docker with retention, reports user units ------
JC="$DIR/job-cleanup.sh"
H="$WORK/jc-home"; RD="$H/actions-runner"
mkdir -p "$WORK/jcbin"
cat > "$WORK/jcbin/docker" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$JC_LOG"
EOF
cat > "$WORK/jcbin/systemctl" <<'EOF'
#!/usr/bin/env bash
printf 'docker.service enabled enabled\ndocker-tidy.timer enabled enabled\nevil-keepalive.service enabled enabled\n'
EOF
chmod +x "$WORK/jcbin/docker" "$WORK/jcbin/systemctl"
jc_fixture() {
  rm -rf "$H"; mkdir -p "$RD/_work/repo/repo" "$RD/_work/_tool/node" "$RD/_diag" "$H/.cache/ms-playwright/chromium" "$H/.cache/other" "$H/.npm/_cacache"
  touch "$RD/_work/repo/repo/file" "$RD/_work/.hidden" "$RD/_diag/Worker.log" "$RD/run.sh" "$H/.npm/_cacache/x"
}
jc() { out="$(env PATH="$WORK/jcbin:$PATH" JC_LOG="$WORK/jc.log" CLEANUP_HOME="$H" RUNNER_DIR="$RD" CLEANUP_ALLOW_ROOT=1 "$@" 2>&1)"; rc=$?; }
jc_fixture; : > "$WORK/jc.log"
jc "$JC"
expect_eq "job-cleanup: exits 0" 0 "$rc"
expect_eq "  empties _work (checkouts, _tool, hidden files) and _diag" "0 0" "$(find "$RD/_work" -mindepth 1 | wc -l | tr -d ' ') $(find "$RD/_diag" -mindepth 1 | wc -l | tr -d ' ')"
expect_eq "  keeps the runner itself" "yes" "$([ -f "$RD/run.sh" ] && echo yes)"
expect_eq "  empties ~/.cache, Playwright browsers included" 0 "$(find "$H/.cache" -mindepth 1 | wc -l | tr -d ' ')"
expect_eq "  keeps ~/.npm (integrity-checked by npm)" "yes" "$([ -f "$H/.npm/_cacache/x" ] && echo yes)"
expect_has "  prunes images older than the retention" "image prune -af --filter until=168h" "$(cat "$WORK/jc.log")"
expect_has "  prunes the build cache with the same retention" "builder prune -af --filter until=168h" "$(cat "$WORK/jc.log")"
expect_has "  removes unused volumes" "volume prune -af" "$(cat "$WORK/jc.log")"
expect_has "  warns about a user unit a job could have left" "unexpected user units for" "$out"
expect_has "  naming it" "evil-keepalive.service" "$out"
expect_not_has "  but not about the kit's own units" "docker-tidy.timer" "$(printf '%s\n' "$out" | grep unexpected)"
jc_fixture; : > "$WORK/jc.log"
jc env CLEANUP_IMAGE_RETENTION=0 CLEANUP_KEEP_CACHE=ms-playwright "$JC"
expect_has "job-cleanup: retention 0 prunes every unused image" "image prune -af" "$(cat "$WORK/jc.log")"
expect_not_has "  without an age filter" "until=" "$(cat "$WORK/jc.log")"
expect_eq "  CLEANUP_KEEP_CACHE keeps the named cache only" "yes no" "$([ -d "$H/.cache/ms-playwright" ] && echo yes || echo no) $([ -d "$H/.cache/other" ] && echo yes || echo no)"
jc_fixture
jc env DRY_RUN=1 "$JC"
expect_eq "job-cleanup DRY_RUN: removes nothing" "yes" "$([ -f "$RD/_work/repo/repo/file" ] && [ -d "$H/.cache/other" ] && echo yes)"
expect_has "  and says what it would remove" "[dry-run] would remove $RD/_work/repo" "$out"
jc env RUNNER_DIR=/etc "$JC"
expect_eq "job-cleanup: refuses a runner folder outside the runner's home" 2 "$rc"
jc env RUNNER_DIR="$H/../x" "$JC"
expect_eq "job-cleanup: refuses '..' in the runner folder" 2 "$rc"
jc env CLEANUP_HOME=/ RUNNER_DIR=/x "$JC"
expect_eq "job-cleanup: refuses / as home" 2 "$rc"
jc env CLEANUP_IMAGE_RETENTION='1h; rm' "$JC"
expect_eq "job-cleanup: refuses a malformed retention" 2 "$rc"
if [ "$(id -u)" = 0 ]; then
  out="$(env CLEANUP_HOME="$H" RUNNER_DIR="$RD" "$JC" 2>&1)"; rc=$?
  expect_eq "job-cleanup: refuses to run as root" 2 "$rc"
fi

# --- OPS-03: jit-runner.sh (one JIT registration per job) ---------------------------------------------------
JR="$DIR/jit-runner.sh"
JIT_SECRET='ghp_JIT-API-TOKEN-DO-NOT-PRINT'
JIT_CONFIG='ENCODED-JIT-CONFIG-DO-NOT-PRINT'
printf '%s\n' "$JIT_SECRET" > "$WORK/jit-token"; chmod 600 "$WORK/jit-token"
cat > "$WORK/jcbin/curl" <<'EOF'
#!/usr/bin/env bash
# Stub GitHub API: records argv and the header file's lines (redacted), answers a JIT config.
printf '%s\n' "$*" >> "$JR_LOG"
prev=""; for a in "$@"; do
  if [ "$prev" = -H ] && [ "${a#@}" != "$a" ]; then sed 's/Bearer .*/Bearer <redacted-but-present>/' "${a#@}" >> "$JR_LOG"; fi
  if [ "$prev" = --data ]; then printf 'BODY %s\n' "$a" >> "$JR_LOG"; fi
  prev="$a"
done
printf '{"runner":{"id":1},"encoded_jit_config":"%s"}' "$JIT_CONFIG_OUT"
EOF
chmod +x "$WORK/jcbin/curl"
jr() { out="$(env PATH="$WORK/jcbin:$PATH" JR_LOG="$WORK/jr.log" JIT_CONFIG_OUT="$JIT_CONFIG" JIT_TOKEN_FILE="$WORK/jit-token" JIT_ALLOW_NONROOT_TOKEN=1 DRY_RUN=1 "$@" 2>&1)"; rc=$?; }
: > "$WORK/jr.log"
jr "$JR" --once
expect_eq "jit-runner --once (dry run): exits 0" 0 "$rc"
expect_has "  asks GitHub for a JIT config of this repository only" "/repos/manudubo/PruebaMapJapan/actions/runners/generate-jitconfig" "$(cat "$WORK/jr.log")"
expect_has "  with the runner's labels and group" 'BODY {"name": "eph-' "$(cat "$WORK/jr.log")"
expect_has "  (labels)" '"labels": ["travelmap-ci"]' "$(cat "$WORK/jr.log")"
expect_has "  the token goes in a header file" "Authorization: Bearer <redacted-but-present>" "$(cat "$WORK/jr.log")"
expect_not_has "  never on the command line" "$JIT_SECRET" "$(cat "$WORK/jr.log")"
expect_not_has "  never in the output" "$JIT_SECRET" "$out"
expect_not_has "  and the JIT config is never printed" "$JIT_CONFIG" "$out"
expect_has "  cleans before and after the job" "runner/job-cleanup.sh as kit-test-user" "$out"
expect_eq "  (twice)" 2 "$(printf '%s\n' "$out" | grep -c 'would run .*job-cleanup.sh')"
expect_eq "  leaves no header file behind" 0 "$(grep -o '@[^ ]*' "$WORK/jr.log" | tr -d @ | while read -r f; do [ -e "$f" ] && echo "$f"; done | wc -l | tr -d ' ')"
chmod 644 "$WORK/jit-token"
jr "$JR" --once
expect_eq "jit-runner: refuses a token file others can read" 2 "$rc"
chmod 600 "$WORK/jit-token"
jr env RUNNER_REPO=manudubo "$JR" --once
expect_eq "jit-runner: refuses an org instead of owner/repo" 2 "$rc"
jr env RUNNER_LABELS='travelmap-ci,"x"' "$JR" --once
expect_eq "jit-runner: refuses labels that could break the JSON body" 2 "$rc"
jr env RUNNER_USER=root "$JR" --once
expect_eq "jit-runner: refuses root as the runner user" 2 "$rc"
jr env JIT_CONFIG_OUT= "$JR" --once
expect_eq "jit-runner: an answer without a JIT config fails the attempt" 1 "$rc"
expect_has "  and says so" "without encoded_jit_config" "$out"
unit="$(cat "$DIR/travelmap-runner-jit.service.example")"
expect_has "jit unit example: marked as an example no script installs" "EXAMPLE ONLY" "$unit"
expect_has "jit unit example: never alongside the persistent runner" "Conflicts=travelmap-runner.service" "$unit"
expect_has "jit unit example: the token file is root's" "JIT_TOKEN_FILE=/etc/travelmap-runner/jit-token" "$unit"
expect_has "cleanup drop-in example: hook after every job" "ACTIONS_RUNNER_HOOK_JOB_COMPLETED=@RUNNER_KIT@/job-cleanup.sh" "$(cat "$DIR/job-cleanup.conf.example")"

# --- OPS-01: nftables per runner user ------------------------------------------------------------------------
NR="$DIR/nftables-runner.sh"
rules="$(env -u PROXY_PORT -u KC_ADMIN_PORT -u KC_ADMIN_PROXY_PORT SELFHOST_ENV_FILE=/nonexistent RUNNER_USERS="kit-test-user" "$NR" render)"
expect_has "nftables: matches the runner user's sockets (jobs and its rootless containers)" 'meta skuid { "kit-test-user" }' "$rules"
expect_has "nftables: the production loopback ports are refused" "ip daddr 127.0.0.0/8 tcp dport { 28080, 28081, 28082 }" "$rules"
expect_has "nftables: on IPv6 loopback too" "ip6 daddr ::1 tcp dport { 28080, 28081, 28082 }" "$rules"
expect_has "nftables: the tailnet and the LAN are refused" "100.64.0.0/10, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16" "$rules"
expect_has "nftables: the tailnet IPv6 range too" "fd7a:115c:a1e0::/48" "$rules"
expect_has "nftables: default policy stays accept (only the runner users are limited)" "policy accept" "$rules"
printf 'PROXY_PORT=31080\nKC_ADMIN_PORT=31081\n' > "$WORK/nr.env"
expect_has "nftables: ports follow the kit's .env" "tcp dport { 31080, 31081, 28082 }" "$(env -u PROXY_PORT -u KC_ADMIN_PORT -u KC_ADMIN_PROXY_PORT SELFHOST_ENV_FILE="$WORK/nr.env" RUNNER_USERS=kit-test-user "$NR" render)"
expect_has "nftables: several runner users" '"kit-a", "kit-b"' "$(RUNNER_USERS="kit-a kit-b" SELFHOST_ENV_FILE=/nonexistent "$NR" render)"
o="$(RUNNER_USERS="root" "$NR" render 2>&1)"; rc=$?
expect_eq "nftables: refuses root as a runner user (it would cut the host)" 2 "$rc"
o="$(RUNNER_USERS='x"; flush ruleset' "$NR" render 2>&1)"; rc=$?
expect_eq "nftables: refuses a user name that could inject rules" 2 "$rc"
o="$(PROD_LOOPBACK_PORTS="28080 99999" "$NR" render 2>&1)"; rc=$?
expect_eq "nftables: refuses a port out of range" 2 "$rc"
o="$("$NR" install 2>&1)"; rc=$?
if [ "$(id -u)" != 0 ]; then expect_eq "nftables install needs root" 2 "$rc"; else t_ok "nftables install root check (skipped as root)"; fi

printf '\n%d passed, %d failed\n' "$pass" "$failn"
[ "$failn" -eq 0 ]
