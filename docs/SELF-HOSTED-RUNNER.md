# Self-hosted CI runner on legion-server

Why: GitHub-hosted minutes ran out (see [CI-COST.md](CI-COST.md)); a self-hosted runner costs no
Actions minutes today (the announced per-minute platform charge is postponed, details there).
The kit is `deploy/selfhost/runner/`; the switch is one repository variable.

## Turn it on

1. Prerequisites on the server: Docker with the `docker-ce-rootless-extras` package, systemd, and
   `chmod 600 deploy/selfhost/.env` (the installer refuses to continue if the runner user can read it).
2. GitHub, repository **Settings > Actions > Runners > New self-hosted runner**: copy the registration
   token (valid one hour). In **Settings > Actions > General** set "Fork pull request workflows" to
   require approval for all outside collaborators (or leave forks off: the repository is private).
3. On the server:
   ```bash
   sudo RUNNER_TOKEN=<token> deploy/selfhost/runner/install.sh      # DRY_RUN=1 to preview
   ```
   The token is read from the environment only; it is not printed, stored or put on a command line.
4. Settings > Secrets and variables > Actions > **Variables**: create `RUNNER` with the value
   `["self-hosted","linux","x64","travelmap-ci"]`. From the next run, `ci.yml`, `security.yml` and
   `keycloak-flow.yml` use the server (a second runner and the `RUNNER_LIGHT` variable are described under "Two lanes"). The deploy workflows stay on GitHub-hosted runners (they publish
   to Pages and hold deploy secrets).

## Roll back

Delete the variables `RUNNER` and `RUNNER_LIGHT` (see "Two lanes" below): the next run is GitHub-hosted again. To remove the runner:
`sudo RUNNER_REMOVE_TOKEN=<token> PURGE_USER=1 deploy/selfhost/runner/uninstall.sh` (token from the
runner's Remove button; without it, delete the offline runner in Settings by hand). If the minutes
are exhausted when you roll back, jobs will not start: raise the spending limit or run CI locally.

## What the installer does and why

| Risk | Control |
|---|---|
| Pull request code runs on your server | Private repository, runner registered to this **repository only** (an org URL is rejected), fork PRs need approval or are off; no `pull_request_target` and no `sudo` in any workflow (tested) |
| Reading production secrets | Dedicated user `gh-runner`, not in `docker`, `sudo`, `adm`; the installer checks it cannot read `deploy/selfhost/.env` or `/var/run/docker.sock`; no `InaccessiblePaths=` (measured on the server: it breaks file creation with ENOSYS) |
| Docker is root | Rootless Docker owned by `gh-runner`: its own daemon, socket and networks, not the production stack's; jobs never touch the host daemon |
| Tampered runner download | Pinned version, SHA-256 verified before extraction (mismatch deletes it and aborts) |
| Leftovers between jobs | The unit empties `_work` on every start; `--ephemeral` (below) removes the runner after one job |
| Token leaks | `ACTIONS_RUNNER_INPUT_TOKEN` environment variable, no shell tracing (tested) |
| Privilege escalation in the unit | `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=full` (not `RestrictSUIDSGID` nor `InaccessiblePaths`: both broke file creation with ENOSYS on the server) |

Installed on the host by root: the apt packages (curl, git, jq, unzip, shellcheck, uidmap, slirp4netns,
dbus-user-session) and Playwright's browser libraries, because `--with-deps` needs root and is
therefore skipped on self-hosted runners (`runner.environment`).

## Automatic updates and reboots on the host

Measured on the server on 2026-10-23: `unattended-upgrade` (timer `apt-daily-upgrade`, fixed at 05:10 UTC)
upgraded `zlib1g`, `needrestart` then restarted every service that uses it, `travelmap-runner` and
`travelmap-runner-light` included (05:10:13 and 05:10:17), and the job running at that moment died with
"The runner has received a shutdown signal".

- The installer writes `/etc/needrestart/conf.d/50-travelmap-runner.conf` (`override_rc` for `^travelmap-runner`)
  when needrestart is installed: the packages are still upgraded, the runners are not restarted behind a job.
  Restart them by hand while idle: `sudo systemctl restart 'travelmap-runner*'`. Uninstalling leaves the file
  (harmless without units). **Verified on 2026-10-27**: at 05:10 UTC `unattended-upgrade` upgraded `libbrotli1`,
  needrestart restarted 3 other services and no runner. To check a later upgrade, run `~/bin/post-window-check.sh`
  (it reads `/var/log/apt/history.log` and `journalctl -u 'travelmap-runner*'`).
- Not handled by the kit: this host's own `unattended-upgrades` drop-in sets `Automatic-Reboot "true"` (it overrides
  `50-unattended-upgrades`), so a kernel update reboots the server and kills any job running then. The owner moved
  the reboot from 05:30 to **09:30 UTC** (06:30 in Argentina) on 2026-10-23: of the 300 workflow runs since 2026-10-21
  none started between 09:00 and 11:00 UTC, and the longest CI chain took 35 minutes. Check the hour against your own
  history (`gh run list --json createdAt`) before copying it. Both runners come back by themselves after a reboot.
- `docker-ce`, `containerd.io` and `tailscale` are upgraded automatically too. Production survives
  (`live-restore` is on, the runner's rootless Docker is a different daemon); a `tailscaled` restart cuts the
  Funnel for a few seconds.

## Playwright 1.64

On the CI host, `tests/e2e/idp-passkey-last.spec.ts` (Chromium, virtual authenticator, fresh Keycloak 26.8.1 per run)
fails with `@playwright/test` 1.64.1 and passes with 1.60.0: 0 of 3 against 3 of 3, run as `gh-runner` with the CI
environment under `systemd-run --scope -p MemoryMax=3G -p CPUQuota=400%`, load average 0.9 to 3.4. The failing tests:
enrolment (`waitForEvent("framenavigated")` times out), the missing-credential message ("We could not use your
passkey" instead of "not available") and the automatic sign-in (no code issued). Not established: whether Playwright's
CDP handling or the Chromium it ships causes it, and which release between 1.61 and 1.64 introduced it.
`.github/dependabot.yml` skips `@playwright/test >= 1.61.0` until that spec passes on a newer version.

## Installed by the kit besides the runner

`install.sh` also writes these on every run (idempotent) so the runner stays usable after a reboot or a restart of the host:

- `/etc/systemd/system/travelmap-runner<-instance>.service.d/10-wait-rootless-docker.conf`: an `ExecStartPre` that
  waits up to 60 s for the `gh-runner` rootless Docker socket (a `systemd --user` service that starts inside
  `user@UID.service`, a little after the unit), so a runner started right after a boot does not race it. If the socket
  never appears the unit fails and `Restart=on-failure` tries again. It takes effect at the unit's next start.
  `uninstall.sh` removes it with the unit.

- User timer `diag-keep` of `gh-runner` (`~/.config/systemd/user/diag-keep.{service,timer}`, from
  `deploy/selfhost/runner/user-units/`): every 10 minutes it copies `~/actions-runner*/_diag/*.log` to
  `~/diag-keep/<runner>/` and deletes copies older than 7 days there, nothing anywhere else. The runner units empty
  `_diag` on every start, so a restart used to wipe the logs of the failure just before it (the failures of
  2026-10-23 morning were lost that way). The unit names the two runners (`actions-runner`, `actions-runner-light`);
  an instance with another name needs its own entry. `uninstall.sh` stops the timer only with `PURGE_USER=1`
  (the home goes with the user); otherwise `systemctl --user disable --now diag-keep.timer` as the runner user.

- User timer `docker-tidy` of `gh-runner` (same directory): the real-stack job leaves unused volumes in the rootless
  Docker (58 volumes, 2.9 GB in one day). The timer fires hourly and the service acts only when **no `Runner.Worker`
  is running** and **at most once a week** (a stamp in `~/.local/state/docker-tidy/`): the CI is busy most of the
  working day, so a fixed weekly time never found it idle (the first version also never could, see below). It runs
  `docker volume prune -f`, `docker image prune -f` (dangling only, never `-a`) and `docker builder prune -f` against
  the runner user's own Docker, never the host's. `pgrep -f '[R]unner.Worker'` carries the brackets on purpose: inside
  `sh -c`, a plain pattern finds the shell that holds it in its own command line and the service reported "job
  running" forever; the test shows both. Run it by hand with `systemctl --user start docker-tidy.service` as the
  runner user (it skips by itself while a job runs or within the week; delete the stamp to force it).

## Maintained on legion-server by hand (not by the kit)

Applied on 2026-10-23. Except for the last two items (policy changes the owner approved explicitly), none of it
touches the host's own policies (unattended-upgrades, apt, timers, journald, firewall, Tailscale/Funnel, the Docker
daemon, production):

- `~/bin/ci-snapshot.sh` (manu, read-only on the system): run it by hand right after a CI failure; it saves load,
  memory, pressure, listeners, runner and container state, the journal of the runners and of apt, and the recent
  runner logs to `~/ci-snapshots/<UTC date>/`.
- One-off cleanup done by hand on 2026-10-23: `docker volume prune -f` as `gh-runner` (58 empty volumes, 2.9 GB;
  `docker-tidy` now repeats that) and `docker builder prune -f` as root (build cache only, 9 GB recovered; images,
  containers and volumes untouched).
- After a kernel update the server reboots at 09:30 UTC (the host's own policy): both runners come back by
  themselves (enabled, `Restart=on-failure`, linger on for `gh-runner`), and the job running then is lost.
- `sysstat` samples every minute and keeps 14 days (`sysstat-collect.timer.d/10-1min.conf`, `HISTORY=14`): the ten-minute
  default hid short load peaks around the CI failures. `~/bin/post-window-check.sh` (read-only) appends to
  `~/propuestas/verif-<UTC date>.txt` what the nightly window did: runner restarts, whether needrestart respected the
  override, apt upgrades, reboot state, `diag-keep` and `status.sh`.

## Old images in the host's Docker (documented, not installed by the kit)

The host's Docker (root, production and the other services) keeps every image it ever pulled: 54 GB on legion-server,
35 GB of it unused, because services run pinned versions while `:latest` and old digests stay. The kit does not touch
that daemon. What runs there, as a root timer of its own (`docker-image-tidy.timer`, Sundays 08:30 UTC, nothing else
of the host's timers modified), is `/usr/local/sbin/docker-image-tidy.sh`, with these rules:

- never an image used by a container, running or stopped (`docker ps -a`); Docker also refuses it;
- never the **newest image of its repository** (tags and digests alike), so there is always something to go back to,
  and never an image younger than 30 days;
- never a `:local` image (built by hand, nothing to pull it from again: `travelmap-*:local`, `jira-tracker`,
  `legion-linkedin-applier`) or one that matches `/etc/docker-image-tidy.keep` (one `grep -E` per line: the bases of
  the TravelMap stack `keycloak|caddy|postgres`, `travelmap`, and the images of periodic `docker run --rm` jobs such
  as `aquasec/trivy`, `itzg/mc-backup`, `python`, `alpine`, `hashicorp/terraform`);
- no `image prune -a`, no volumes, no containers. `DRY_RUN=1` lists what it would remove.

The first run removed 15 stale images (10.85 GB), such as `grafana/grafana:latest` and old `immich` tags, all of
them superseded by the pinned versions the containers run. Rollback of a `:local` image is a rebuild from the
checkout (`deploy.sh` builds them; the registry bases are pulled again), because Docker keeps only the newest build
of a tag and the host's weekly cleanup removes the dangling ones. The script:

```bash
#!/usr/bin/env bash
# Borra imágenes Docker sin contenedor, de más de 30 días, no ":local", fuera de la lista de excepciones y que
# NO sean la más reciente de su repositorio (siempre queda una para volver atrás). DRY_RUN=1 solo lista.
# Docker rechaza borrar imágenes en uso (no se usa -f); además se excluyen a mano las de cualquier contenedor,
# parado o en marcha.
set -uo pipefail
KEEP=/etc/docker-image-tidy.keep
MAX_AGE_DAYS="${MAX_AGE_DAYS:-30}"
cut_ts=$(date -u -d "-${MAX_AGE_DAYS} days" +%s)
keep_re=$(grep -vE '^\s*(#|$)' "$KEEP" 2>/dev/null | paste -sd'|' -)

# Imágenes usadas por algún contenedor (parado o en marcha).
mapfile -t in_use < <(docker ps -aq | xargs -r docker inspect --format '{{.Image}}' | sort -u)

# La imagen más reciente de cada repositorio (tags y digests): nunca se borra, es el punto de retorno.
declare -A newest_ts newest_id
mapfile -t all_ids < <(docker images -aq --no-trunc | sort -u)
for id in "${all_ids[@]}"; do
  ts=$(date -u -d "$(docker image inspect -f '{{.Created}}' "$id")" +%s 2>/dev/null) || continue
  for ref in $(docker image inspect -f '{{range .RepoTags}}{{.}} {{end}}{{range .RepoDigests}}{{.}} {{end}}' "$id"); do
    repo="${ref%%@*}"
    case "${repo##*/}" in *:*) repo="${repo%:*}" ;; esac
    if [ "$ts" -gt "${newest_ts["$repo"]:-0}" ]; then newest_ts["$repo"]="$ts"; newest_id["$repo"]="$id"; fi
  done
done

freed=0; n=0
for id in "${all_ids[@]}"; do
  printf '%s\n' "${in_use[@]:-}" | grep -qxF "$id" && continue
  created=$(docker image inspect -f '{{.Created}}' "$id") || continue
  [ "$(date -u -d "$created" +%s)" -lt "$cut_ts" ] || continue
  mapfile -t tags < <(docker image inspect -f '{{range .RepoTags}}{{.}}{{"\n"}}{{end}}' "$id" | grep -v '^$')
  skip=0
  for t in "${tags[@]:-}"; do
    case "$t" in *:local) skip=1 ;; esac
    [ -n "$keep_re" ] && printf '%s\n' "$t" | grep -qE "$keep_re" && skip=1
  done
  [ "$skip" = 1 ] && continue
  # La más reciente de su repositorio (incluye el caso de ser la única): se conserva como punto de retorno.
  latest=0
  for ref in $(docker image inspect -f '{{range .RepoTags}}{{.}} {{end}}{{range .RepoDigests}}{{.}} {{end}}' "$id"); do
    repo="${ref%%@*}"
    case "${repo##*/}" in *:*) repo="${repo%:*}" ;; esac
    [ "${newest_id["$repo"]:-}" = "$id" ] && latest=1
  done
  if [ "$latest" = 1 ]; then
    echo "conservada ${tags[*]:-$id} (la más reciente de su repositorio: punto de retorno)"
    continue
  fi
  size=$(docker image inspect -f '{{.Size}}' "$id")
  target=("${tags[@]}"); [ "${#tags[@]}" -eq 0 ] && target=("$id")
  if [ "${DRY_RUN:-0}" = 1 ]; then
    echo "[dry-run] borraría ${target[*]} ($((size / 1048576)) MB, creada $created)"
  elif docker image rm "${target[@]}" >/dev/null 2>&1; then
    echo "borrada ${target[*]} ($((size / 1048576)) MB)"; freed=$((freed + size)); n=$((n + 1))
  else
    echo "omitida ${target[*]}: Docker la rechazó (en uso)"
  fi
done
[ "${DRY_RUN:-0}" = 1 ] || { echo "imágenes borradas: $n, ~$((freed / 1048576)) MB"; docker builder prune -f --filter "until=168h" | tail -1; }
```

The service is a `Type=oneshot` running that script with `Nice=19` and `IOSchedulingClass=idle`; the timer is
`OnCalendar=Sun *-*-* 08:30:00 UTC`, `Persistent=true`. Revert: `systemctl disable --now docker-image-tidy.timer` and
remove the two units, the script and the keep list. Removed images come back with `docker pull`.

## Residual risks (read before enabling)

- **Not a VM.** A malicious workflow can still use the CPU, disk, memory and network of the server,
  reach the Tailscale network and anything the host routes, and attack the kernel through rootless
  containers. Only run code you trust: merge your own branches, never approve outside PRs. For stronger
  isolation put the runner in its own VM.
- **Ports.** The real-stack job publishes Postgres/Keycloak/backend on 5432, 8080, 8787 and 5173 of the
  rootless network namespace; it conflicts with nothing in the production stack unless that publishes the
  same ports on the same user, which it does not (different daemon).
- **Persistent runner by default.** The registration token is single-use for registering, but the runner
  then stays registered and picks up jobs until removed. `RUNNER_EPHEMERAL=1` makes it exit after one
  job, but then a fresh registration token (or a JIT config via an API credential, deliberately not
  stored here) is needed per job, so it is only practical with your own re-registration wrapper. That
  wrapper is `runner/jit-runner.sh` (JIT config per job, cleanup before and after, token in a root-only
  file), prepared but not installed: `docs/security/ops-03-runners-efimeros.md`.
- **Runner version.** The pinned release will age; GitHub refuses very old runners. Bump
  `RUNNER_VERSION` and `RUNNER_SHA256` together (hash from the release notes) and re-run the installer.
- **Billing.** The $0.002/min self-hosted charge is postponed, not cancelled ([CI-COST.md](CI-COST.md)).
- **Availability.** If the server or the runner is down, CI queues until it returns; roll back by deleting
  the variable.
- The installer first ran as dry runs and unit tests; since 2026-10-22 it is installed and in use on legion-server (both runners, the maintenance units below), where it was corrected by the traps measured there.

## Playwright on a very new Ubuntu

Playwright 1.60 has no browser builds for Ubuntu 26.04 (`Playwright does not support chromium on
ubuntu26.04-x64`, seen on legion-server). The installer therefore sets
`PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64` both for the browser libraries it installs and in the
runner's service environment, so every job downloads the 24.04 builds. Override with
`PLAYWRIGHT_PLATFORM=<platform>` when running `install.sh`, or `PLAYWRIGHT_PLATFORM=` to turn it off.

## Tools GitHub-hosted runners ship and this host lacks

Found by the first real runs on legion-server (everything else in the backend suite, 2692 tests, passed):

| Needed by | Missing tool | Handled by |
|---|---|---|
| `backend/src/email/email-render.test.ts` (Keycloak e-mail harness) | `java` | `ci-tools.sh`: `default-jdk-headless` |
| `backend/tests/system/upgrade-path.test.ts` (schema dump compare) | `pg_dump` 16 | `ci-tools.sh`: `postgresql-client-16` from the PostgreSQL apt repository |
| Lighthouse step of `security.yml` | a system Chrome | the step falls back to the Playwright Chromium (`CHROME_PATH`) |

`ci-tools.sh` verifies the repository key's fingerprint and pins the repository to priority 100, so it supplies
only packages Ubuntu lacks and never replaces a system one. Remove it with `rm /etc/apt/sources.list.d/pgdg.list
/etc/apt/preferences.d/pgdg /usr/share/keyrings/pgdg.gpg`.

## WebKit on Ubuntu 26.04

Playwright's WebKit is built for Ubuntu 24.04 and links ICU 74 and `libxml2.so.2`; 26.04 has ICU 78 and
`libxml2.so.16`, so `e2e-webkit` died at launch with "Host system is missing dependencies (libicu74, libxml2)".
`webkit-compat-libs.sh` fetches exactly those two packages from Ubuntu 24.04 into `/opt/playwright-compat` (apt
verifies the signatures in a throw-away state; nothing is installed with `dpkg -i`, no noble source is added to the
host) and the directory is registered with the dynamic linker (`/etc/ld.so.conf.d/playwright-compat.conf` + `ldconfig`).
Not through `LD_LIBRARY_PATH`: WebKit's `pw_run.sh` sets its own and hid ours (measured). The sonames differ from the
system's, so nothing clashes, and no service restart is needed.

## Two lanes: a second runner so jobs overlap

One runner runs one job at a time, so a push cost the sum of every job (about 44 minutes measured). Most jobs do not
share anything, so a **second runner** on the same host lets them overlap:

| Lane | Jobs | Why they stay together |
|---|---|---|
| `RUNNER` (label `travelmap-ci`) | `e2e`, `e2e-webkit`, `e2e-mobile`, `e2e-selfhost`, `idp-flow` | all bind the preview port 5173; `idp-flow` also starts fixed-name `--network host` containers (8080, 8787, 55432, 8025, 1025) |
| `RUNNER_LIGHT` (label `travelmap-light`) | `changes`, typechecks, `test-frontend`, `test-backend` (Postgres 5432), `build-backend`, `test-scripts` (28099/39000), `gitleaks`, `accessibility` (4173) | each uses its own port or none |

Install the second runner (same user, same rootless Docker, own directory and service), with a fresh token:

```bash
sudo env RUNNER_INSTANCE=light RUNNER_TOKEN=<token> bash deploy/selfhost/runner/install.sh
```

then set the repository variable `RUNNER_LIGHT` to `["self-hosted","linux","x64","travelmap-light"]`. Rollback: delete
`RUNNER_LIGHT` (light jobs fall back to `RUNNER`) and run `RUNNER_INSTANCE=light uninstall.sh`. Never move an e2e job
to the light lane without giving it a port of its own first.

Playwright workers: `tests/playwright.config.ts` reads `PW_WORKERS` (default 2). The e2e jobs pass 3 on self-hosted
runners (12 cores, 15 GB RAM shared with the production stack, about 6 GB free): watch memory before raising it,
two lanes plus Keycloak and the browsers add up.
