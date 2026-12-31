# Self-hosting TravelMap on a home server

This guide runs the backend, Keycloak (login) and Postgres on your own Ubuntu
machine with Docker, reachable from the internet over HTTPS. The website itself
stays on GitHub Pages (`https://manudubo.github.io/tplan/`) and calls
your server in the default `FRONTEND_MODE=pages`; with `FRONTEND_MODE=selfhost` this server serves it too (same
origin, see "Hosting the frontend on this server"). The diagram below shows the `pages` mode.

Everything is copy-paste. Each step ends with **Verify**: do not go on until
it passes. All commands run on the server over SSH, which works from a phone
(Termius, Blink, JuiceSSH).

The kit lives in `deploy/selfhost/`:

| Path | What it is |
|---|---|
| `docker-compose.prod.yml` | The stack: postgres, backend, keycloak, proxy (+ cloudflared) |
| `.env.example` | Every setting, explained. Your copy is `.env` (secret, never committed) |
| `scripts/bootstrap.sh` | Checks the server; prepares `.env`. Changes nothing unless you pass a flag |
| `scripts/deploy.sh` | Build, migrate the database, start, wait until ready. Safe to re-run |
| `scripts/keycloak-apply.sh` | Create/update the login realm with Terraform (production profile) |
| `scripts/add-user.sh` | Create an account and email the person a link to choose a password |
| `scripts/purge-unverified.sh`, `purge-timer.sh` | Open sign-up only: delete never-verified accounts (dry run by default), hourly timer |
| `scripts/purge-events.sh` | Delete product events older than 90 days (dry run by default); timer: `purge-timer.sh install events` |
| `scripts/stats.sh` | Owner statistics, read only: events per day, active users per week, browser errors (run on the server) |
| `scripts/funnel.sh` | Publish the server with Tailscale Funnel (port 443 only) |
| `scripts/status.sh` | One-screen health report (containers, disk, backups, log summary) |
| `scripts/logs-report.sh`, `alert-hook.sh` | Summary of the backend JSON logs (5xx, 429, `auth.jwt_rejected`, recovery client use); optional e-mail or ntfy alert, off by default ([Recovery client alert](#recovery-client-alert)) |
| `scripts/healthcheck-ping.sh` | Checks the public site and pings a free external monitor (healthchecks.io, Uptime Kuma push); you are told when pings stop. Off unless `HEALTHCHECK_PING_URL` is set ([Uptime alert](#uptime-alert)) |
| `scripts/smoke.sh` | Read-only end-to-end check of the live site: API, login redirect pages, realm, headers, CORS, optional real sign-in |
| `scripts/backup.sh`, `restore.sh`, `backup-timer.sh` | Backups, restore, restore drill, daily timer |
| `scripts/update.sh` | Backup, pull new code, redeploy |
| `scripts/gen-secrets.sh` | Fill/rotate random secrets in `.env` |
| `scripts/compose.sh` | `docker compose` with your settings (`./scripts/compose.sh logs -f backend`) |

---

## How it fits together

Default mode, **single-host** with Tailscale Funnel (no domain, no router ports):

```
 Phone / laptop browser
   │  https://manudubo.github.io/tplan/   (GitHub Pages: HTML/JS only)
   │
   │  https://legion-server.tailad4a36.ts.net/api/...   and   .../auth/...
   ▼
 Tailscale Funnel (Tailscale's servers, valid HTTPS certificate)
   │  encrypted tunnel, no open port on your router (works behind CGNAT)
   ▼
 legion-server ── tailscaled ──► 127.0.0.1:28080
                                    │
                         ┌──────────┴───────────┐  Docker network "edge"
                         │  proxy (Caddy, HTTP) │  /api/*  → backend:8787
                         │                      │  /auth/* → keycloak:8080
                         └──────────────────────┘  /auth/admin, master realm → 404
                              │            │
                        backend (Node)   Keycloak ◄── 127.0.0.1:28081 (scripts;
                              │            │            not a browser console)
                         ─────┴────────────┴─────  Docker network "db" (no internet)
                                 Postgres 16
                          databases: travelmap, keycloak
```

Optional **subdomains** mode (your own domain on Cloudflare):
`https://api.<DOMAIN>/api/...` and `https://auth.<DOMAIN>/auth/...`, through a
Cloudflare Tunnel (no open ports) or Caddy with Let's Encrypt (ports 80/443
forwarded). See [Subdomains mode](#subdomains-mode-your-own-domain).

### Single-host vs subdomains

| | single-host + Funnel (default) | subdomains + Cloudflare Tunnel | subdomains + Caddy |
|---|---|---|---|
| Needs a domain | no | yes (on Cloudflare DNS) | yes |
| Router port forwarding | no | no | 80 + 443 |
| Works behind CGNAT | yes | yes | no |
| HTTPS certificate | Tailscale | Cloudflare | Let's Encrypt |
| Public URL | `https://<machine>.<tailnet>.ts.net` | `https://api.<domain>`, `https://auth.<domain>` | same |
| Bandwidth | Funnel is rate-limited (fine for a few users; not for big uploads) | generous | your uplink |
| Passkeys bound to | the `.ts.net` name | `auth.<domain>` | `auth.<domain>` |

Funnel caveats: Tailscale does not publish a fixed bandwidth limit for Funnel and
it may change; it is meant for light use (this app sends small JSON). If you
rename the machine or the tailnet, the public URL changes **and every passkey
stops working** (see [Passkeys](#passkeys-and-the-host-name)).

---

## Before you start on a shared server

> **legion-server already runs other services** (Home Assistant, AdGuard, game
> servers...). The kit is built not to disturb them:
>
> - One compose project (`travelmap`), containers named `travelmap-*`, its own
>   Docker networks and volumes. It never stops, removes or edits other containers.
> - It publishes only three ports, all on **127.0.0.1** (not reachable from your
>   LAN): `28080` (proxy, for Funnel), `28081` (Keycloak, for the scripts and SSH
>   tunnels) and `28082` (the proxy's tailnet-only admin listener, for
>   `tailscale serve`). `deploy.sh` stops with a clear message if one is already in
>   use; change `PROXY_PORT` / `KC_ADMIN_PORT` / `KC_ADMIN_PROXY_PORT` in `.env` if so.
> - Tailscale: it only ever touches Funnel **port 443**. Your existing
>   `:8443` (Home Assistant, Funnel) and `:8081` (tailnet only) entries are left
>   alone; if 443 is already used for something else, `funnel.sh` stops instead
>   of overwriting. It never runs `tailscale serve reset`.
> - Firewall: **no change needed**. ufw already allows your LAN and
>   `tailscale0`; Funnel reaches the proxy through 127.0.0.1. `bootstrap.sh`
>   never touches ufw, sshd or sysctl unless you pass a flag.
> - Memory: limits are postgres 512 MB, backend 256 MB, Keycloak 1 GB (Java heap
>   256–768 MB), proxy 128 MB: about **1.9 GB worst case**, ~0.6 GB typical.
> - All state lives in the checkout: `deploy/selfhost/.env`, `state/`
>   (Terraform: `state/terraform/keycloak`; an older `state/terraform` layout is
>   moved there automatically), `backups/`, plus the Docker volumes `travelmap_pgdata`,
>   `travelmap_caddy_data`, `travelmap_caddy_config`.

---

## Prerequisites

- Ubuntu server with Docker + the compose plugin (legion-server has Docker 29
  and Compose v5) and `git`, `curl`, `python3`, `openssl` (standard on Ubuntu).
- **Tailscale** installed and logged in (legion-server: done, name
  `legion-server.tailad4a36.ts.net`).
- **An email account to send sign-in emails** (verification codes, password
  resets). Pick one:
  - **Gmail (no domain needed)**: turn on 2-step verification, then create an
    *App password* (Google Account → Security → App passwords; Google shows 16
    letters, paste them as shown, spaces or not). Limit ~500 emails/day; Gmail
    sends as your address whatever `MAIL_FROM` says. Settings:
    `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=587`, `SMTP_SECURE=starttls`,
    `SMTP_USER=you@gmail.com`, `SMTP_PASS=<app password>`,
    `MAIL_FROM=you@gmail.com`, `MAIL_FROM_NAME=TravelMap`, `EMAIL_PROVIDER=smtp`
    (exact steps and the alternatives: [Which sender address](#which-sender-address)). The same
    account sends both the app's sign-in codes and Keycloak's emails (invites,
    password resets). Plain SMTP (`SMTP_SECURE=none`) is refused: both the
    backend and the production realm require TLS.
  - **Resend** (needs your own domain verified in Resend; without one it only
    delivers to your own address): `EMAIL_PROVIDER=resend`,
    `RESEND_API_KEY=re_...`, `MAIL_FROM=login@yourdomain`; Keycloak
    then uses Resend's SMTP relay automatically.
- Access to the GitHub repository settings (to set 4 secrets).
- Subdomains mode only: a domain on Cloudflare DNS and a free Cloudflare account.

---

## Which sender address

Every e-mail the system sends (Keycloak's verification, invite and reset mails,
and the backend's sign-in and recovery codes) comes from **one** sender that you
set **once** in `.env`:

| Setting | Meaning |
|---|---|
| `MAIL_FROM` | The address, e.g. `you@gmail.com`. (`Name <you@gmail.com>` also works.) |
| `MAIL_FROM_NAME` | The display name people see; default `TravelMap`. |
| `EMAIL_FROM`, `SMTP_FROM` | Old names, still accepted as aliases of `MAIL_FROM`. |

Precedence: there is none to remember, because the values must **agree**. If
`MAIL_FROM`, `EMAIL_FROM` and `SMTP_FROM` give different addresses, or two of
them give different display names, every script (`deploy.sh`, `keycloak-apply.sh`,
`status.sh`, `mail-test.sh`) and the backend stop with a message naming the two
settings. Keep only `MAIL_FROM`/`MAIL_FROM_NAME` and delete the old lines.
`scripts/lib/common.sh` turns the pair into the values docker compose passes to
the backend and `keycloak-apply.sh` passes to Terraform (`smtp_from`,
`smtp_from_display_name`, the realm's `smtp_server` block).

Which address to send from is a real choice:

| Option | Cost | Setup | Fits when |
|---|---|---|---|
| **A. A dedicated Gmail account + app password (start here)** | free | minutes, no domain | a few users; works with the current SMTP settings |
| **B. Your own domain (later)** with Resend or Brevo | domain about US$10/year (varies by registrar and ending); the sending services have free tiers (limits change: check their pages) | DNS records: SPF, DKIM, DMARC | you want a branded From such as `login@yourdomain` and the best chance of reaching the inbox |

**Free domains and subdomains are a poor fit for this.** Sending mail that
lands in the inbox needs DNS control (SPF, DKIM, DMARC records) and a reputation
that is yours. Free domain endings and free subdomains of shared services are
often blocked or distrusted by mailbox providers and are frequently revoked, so
mail from them tends to go to spam or to be rejected. A `*.ts.net` name from
Tailscale cannot carry these records. If you want your own sender, buy a domain.

### Option A: dedicated Gmail account (the steps)

Use a **new** account used only for this (not your personal one): the app
password gives full mail access to whoever holds it.

1. Create the account at <https://accounts.google.com/signup> (for example
   `yourname.travelmap@gmail.com`).
2. Turn on 2-Step Verification: Google Account → Security → 2-Step Verification.
   Google requires it before app passwords exist.
3. Create an app password: Google Account → Security → App passwords (search
   "app passwords" in the account search if the entry is hidden), name it
   `travelmap`, and copy the 16 letters Google shows once.
4. On the server edit `.env` (`nano .env`) and set these lines. **You type the
   password yourself, nobody else needs it; never paste it into chat, a commit
   or an issue.**
   ```
   MAIL_FROM=yourname.travelmap@gmail.com
   MAIL_FROM_NAME=TravelMap
   EMAIL_PROVIDER=smtp
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=587
   SMTP_SECURE=starttls
   SMTP_USER=yourname.travelmap@gmail.com
   SMTP_PASS=<the 16 letters>
   ```
   Delete any old `EMAIL_FROM=` / `SMTP_FROM=` lines (or make them equal).
5. Test the backend path: `./scripts/mail-test.sh you@example.com` (add
   `--dry-run` first to only see the settings). It sends one message titled
   *[TravelMap mail test]*.
6. Push the same sender to Keycloak: `./scripts/keycloak-apply.sh`, then
   `./scripts/deploy.sh --no-build` so the backend container picks up the new
   `.env`. Check `./scripts/status.sh` (section *E-mail*) and, for Keycloak's
   side, `./scripts/add-user.sh you@example.com` (the invite mail).

What to expect from Gmail (from Google's published behaviour as last known;
**to be verified** on your account): the From shown is always the account address
(`MAIL_FROM` should therefore equal `SMTP_USER`, and `status.sh` warns if not);
an app password exists only with 2-Step Verification on; personal accounts have a
daily sending limit of approximately 500 messages. Mail from a brand-new account
may land in spam at first; mark it "not spam" once.

### Option B: own domain later (outline)

1. Buy a domain (about US$10/year) at any registrar; put its DNS on a provider
   that lets you add TXT/CNAME records (Cloudflare is free).
2. Create a free account at Resend or Brevo, add the domain, and add the
   records they show: **SPF** (a TXT record naming the sender), **DKIM** (the
   signing key, usually CNAME/TXT records) and then a **DMARC** TXT record at
   `_dmarc.yourdomain` (start with `v=DMARC1; p=none; rua=mailto:you@yourdomain`
   and tighten after a few weeks of clean reports).
3. Wait until the service shows the domain as verified, then set in `.env`:
   `MAIL_FROM=login@yourdomain`, `MAIL_FROM_NAME=TravelMap`, and either
   `EMAIL_PROVIDER=resend` + `RESEND_API_KEY` (Keycloak then uses Resend's SMTP
   relay automatically) or the provider's SMTP host/user/password in the
   `SMTP_*` lines with `EMAIL_PROVIDER=smtp`.
4. Run steps 5 and 6 above.

---

## Step by step (single-host, Tailscale Funnel)

### 1. Get the code

```bash
cd ~
git clone https://github.com/manudubo/tplan.git travelmap
cd ~/travelmap/deploy/selfhost
```

**Verify:** `ls scripts` lists `deploy.sh`, `status.sh`, ...

### 2. Check the server (changes nothing)

```bash
./scripts/bootstrap.sh
```

**Verify:** Docker shows `[ OK ] ... left as is`, Tailscale shows
`logged in as legion-server.tailad4a36.ts.net`, the ports line says free.
If it says your user cannot talk to Docker:
`sudo usermod -aG docker $USER`, log out, log in, re-run.

### 3. Create your settings file

```bash
./scripts/bootstrap.sh --setup     # creates .env (mode 600) and random secrets
nano .env
```

Fill in (everything else has working defaults):

| Setting | Value |
|---|---|
| `PUBLIC_HOST` | `legion-server.tailad4a36.ts.net` (already the default) |
| `MAIL_FROM`, `MAIL_FROM_NAME`, `EMAIL_PROVIDER`, `SMTP_*` / `RESEND_API_KEY` | the one sender and its SMTP login: [Which sender address](#which-sender-address) |
| `NOMINATIM_CONTACT` | your email (OpenStreetMap asks apps to give a contact) |

Save with `Ctrl+O`, `Enter`, `Ctrl+X`.

**Verify:** `ls -l .env` shows `-rw-------`, and `grep -c CHANGE_ME .env` prints `0`.

### 4. Allow Funnel in your tailnet (from the phone, once)

1. Open <https://login.tailscale.com/admin/dns> → **HTTPS Certificates** → *Enable*
   (MagicDNS must be on too).
2. Open <https://login.tailscale.com/admin/acls/file> and make sure the policy has a
   `funnel` node attribute. Your Home Assistant Funnel already needs it, so it is
   probably there:
   ```json
   "nodeAttrs": [
     { "target": ["autogroup:member"], "attr": ["funnel"] }
   ]
   ```

**Verify:** on the server, `tailscale funnel status` lists your existing
`:8443` Funnel entry (proof Funnel is allowed for this machine).

### 5. Start the stack

```bash
./scripts/deploy.sh
```

The first run builds two images (5–10 minutes), creates the databases, runs
the database checks and migrations, starts everything and waits until ready.

**Verify:** it ends with
`[ OK ] Backend ready (/api/health/ready = 200)` and
`[ OK ] Reverse proxy OK`. Running it again changes nothing and says
`Database already up to date`.

### 6. Create the login realm

```bash
./scripts/keycloak-apply.sh
```

It shows what it will create (about 25 items) and asks; type `y`.

It applies `terraform/keycloak` with `profile = "production"`: exact redirect
pages for `FRONTEND_ORIGIN` (no wildcards), the app's root/base URL
(`FRONTEND_ORIGIN` + `FRONTEND_BASE_PATH`, defaults in `config/deploy-defaults.json`;
it is the "Back to application" link of Keycloak's error pages and never
localhost: the script and the plan refuse it), HTTPS required, the passkey rpId
`PUBLIC_HOST`, temporary lockouts after 10 wrong passwords, a 12-character
password minimum, email through your `SMTP_*`, **no test users and no
self-registration** unless you opt in (you invite people in step 9; see
[Open sign-up](#open-sign-up)), and the `travelmap-recovery` client whose
secret it writes to `.env` for the backend. Terraform itself refuses to
apply if one of these production rules is not met (for example SMTP without
TLS). It talks to Keycloak on `http://127.0.0.1:28081/auth`, which never
leaves the machine.

**Verify:** the last line is
`[ OK ] Realm 'japan-trip' applied. Issuer: https://legion-server.tailad4a36.ts.net/auth/realms/japan-trip`.
Running it again prints `No changes`.

**One command, always.** Updates (including a provider bump that changes the
realm) are applied by this same single command; there is no manual
`-target=keycloak_realm.japan_trip` step. (Only the very first run creates the
realm on its own before the rest, and the script does that for you.) A plan
that only *updates* the realm and *creates* the new items is normal.

**If the plan shows destroys, stop and send it.** `keycloak-apply.sh` refuses to
apply a plan that destroys or replaces anything (it lists the objects and
exits) unless you re-run with `ALLOW_DESTROY=1`. Do not set that to get past
it: send the contents of `deploy/selfhost/state/terraform/keycloak/plan.txt`
(no secrets in it) and wait. Destroys of protocol mappers or of the
`travelmap-recovery` role mapping are never expected on an update.

### 7. Publish it with Funnel

```bash
./scripts/funnel.sh enable
```

It prints the Tailscale configuration before and after. Your existing `:8443`
and `:8081` entries must still be there; a new `https://...ts.net (Funnel on)`
entry points `/` to `http://127.0.0.1:28080`.

**Verify (from the phone on mobile data, Wi-Fi off):** open
`https://legion-server.tailad4a36.ts.net/api/health/ready` → `{"status":"ready"}`.
DNS for a new Funnel can take a few minutes.

### 8. Point the website at your server

GitHub → repository → **Settings → Secrets and variables → Actions → New repository secret**:

| Secret | Value |
|---|---|
| `VITE_API_URL` | `https://legion-server.tailad4a36.ts.net/api` |
| `VITE_KEYCLOAK_URL` | `https://legion-server.tailad4a36.ts.net/auth` |
| `VITE_KEYCLOAK_REALM` | `japan-trip` |
| `VITE_KEYCLOAK_CLIENT_ID` | `japan-trip-frontend` |

Then rebuild the site: **Actions → "Deploy Frontend to GitHub Pages" → latest run
→ Re-run all jobs** (or push any commit to `main`; the deploy runs after CI
passes).

Notes:
- Set **both** `VITE_API_URL` and `VITE_KEYCLOAK_URL`. With both empty the site
  builds as a demo without login; with only one set the build **fails** on purpose.
- Do **not** set `CLOUDFLARE_API_TOKEN`: that would also deploy the backend to
  Cloudflare Workers (`deploy-backend.yml`). Without it that workflow skips itself.

**Verify:** after the deploy finishes, open
`https://manudubo.github.io/tplan/dashboard.html`, press *Sign in*; the
login page is served from `legion-server.tailad4a36.ts.net/auth/...`.

### 9. First account

There are two ways to get your first account. Pick one.

**A. Sign up on the website** (needs `REGISTRATION_ENABLED=true` in `.env`, see
[Open sign-up](#open-sign-up); with the default `false` the button is not shown
and the realm refuses registration). Open
`https://manudubo.github.io/tplan/`, press **Sign up**, type your email
(it becomes your username) and let the browser create a **passkey** (Face ID,
Touch ID, Windows Hello, Android). You land on the dashboard, which asks for a
**6-digit code** emailed to that address; type it and the app opens. No password
is created. If the device cannot do passkeys, use the *"Can't use a passkey?
Get a code by email"* link on that page to set a password instead.

**B. Invite yourself from the server** (works with sign-up closed, and is the
way to add other people while it stays closed):

```bash
./scripts/add-user.sh you@gmail.com "Your Name"
```

It prints `[ OK ] Email sent to you@gmail.com`. Open that email (subject
*Update Your Account*, from your Gmail address) within 12 hours, click the
link, choose a password (at least 12 characters, not your email), and you see
*Your account has been updated*. Click **Back to application**, press
**Sign in** and use your email and that password. Register a passkey from the
profile page if you want. Link expired or lost: `./scripts/add-user.sh --resend you@gmail.com`.
Invited accounts are already verified, so there is no code step.

**Verify:** the dashboard shows your name; `./scripts/status.sh` ends with
`All checks passed.`

### 10. Backups

```bash
./scripts/backup.sh              # first backup now
./scripts/backup-timer.sh install   # daily at ~03:30 (asks for sudo)
./scripts/restore.sh --drill     # practice restore, changes nothing
```

**Verify:** `./scripts/backup.sh --list` shows a backup; the drill ends with
`Drill passed`. See [Backups](#backups-and-restore) for encryption (`BACKUP_AGE_RECIPIENTS_FILE`,
needed before any off-site copy) and off-site copies.

### 11. Uptime monitoring

Add a free HTTP monitor (UptimeRobot, Better Stack, healthchecks.io...) on
`https://legion-server.tailad4a36.ts.net/api/health/ready`, every 5 minutes,
alert on anything but 200. It answers 503 when the database is down or not
migrated. (`/api/health` only proves the backend process answers.)

---

## Daily operations

| Task | Command |
|---|---|
| Health report (includes which From is in effect and whether SMTP is set) | `./scripts/status.sh` |
| Which commit is deployed: `status.sh` section *Deployed commit* compares the backend image label and the frontend's `/version.json` with this checkout; from anywhere, `curl -s https://PUBLIC_HOST/version.json` (self-hosted frontend) or the Pages site's `version.json`. The API never shows it (SEC-24) | `./scripts/status.sh` |
| Send one test e-mail (`--dry-run` = show settings only) | `./scripts/mail-test.sh you@example.com` |
| Summary of the backend logs: 5xx, 429, `auth.jwt_rejected`, recovery client use (`--since 1h`, `--json`) | `./scripts/logs-report.sh` |
| Logs (one JSON object per line) | `./scripts/compose.sh logs -f --tail=100 backend` (or `keycloak`, `proxy`, `postgres`) |
| Summary of the backend logs: 5xx, 429, rejected tokens, rate limits, slowest routes (no e-mails, IPs or ids) | `./scripts/logs-report.sh` (`--since 7d`, or a saved file: `./scripts/logs-report.sh backend.log`; needs `jq`) |
| Restart one service | `./scripts/compose.sh restart backend` |
| Stop everything (data kept) | `./scripts/compose.sh down` (start again: `./scripts/deploy.sh --no-build`) |
| Check the live site end to end (also runs at the end of `update.sh`) | `./scripts/smoke.sh` (from a laptop: `PUBLIC_HOST=<host> ./scripts/smoke.sh --public-only`) |
| Update to the latest code | `./scripts/update.sh` |
| Take Funnel offline | `./scripts/funnel.sh disable` |

**Updating** (`update.sh`): backup → `git pull --ff-only` → `deploy.sh` (build,
pre-flight, migrate, restart only what changed) → shows pending Keycloak
changes, then runs `./scripts/smoke.sh` and exits 1 with a FAIL summary if the live
site is broken (it never rolls back by itself). Apply pending Keycloak changes with
`./scripts/keycloak-apply.sh` and re-run the smoke test. To roll back the code:
`git checkout <previous-commit> && ./scripts/deploy.sh`. Database migrations
only go forward; if an update damaged data, restore the backup it took.

**Backend/deploy note, change queue (mobile UX WP-11, `docs/design/mobile-ux-v2/WP-11-change-queue.md`).** The backend
image is rebuilt (`update.sh` does it) and `deploy.sh` runs migration `0031_idempotency_keys` before it starts; there is
no new step. The migration only adds a table (`idempotency_keys`, the stored answers of retried expense and place
creates, kept 7 days and swept by the requests themselves), so it is forward-only and an older backend image runs
against the migrated database unchanged: to roll the code back, check out the previous commit and run `deploy.sh`; the
table stays unused (`DROP TABLE idempotency_keys;` if you want it gone). The frontend switch is `FEATURE_CHANGE_QUEUE`
in `deploy/selfhost/.env` (`false` removes the queue and the Today card's quick actions at the next frontend build,
which `update.sh` runs; unset or anything else leaves it on). There is no runtime flag service: turning the queue off
is that rebuild.

**Frontend note, reorder mode (mobile UX WP-14, `docs/design/mobile-ux-v2/WP-14-reorder.md`).** No server step: it is a
frontend-only change. The switch is `FEATURE_REORDER_MODE` in `deploy/selfhost/.env` (`false` removes the labelled handle,
the "Reorder" mode and the animated moves at the next frontend build, which `update.sh` runs; unset or anything else leaves
it on). Off, the place rows behave exactly as before.

**Frontend note, anchored day list over the map (mobile UX WP-15, `docs/design/mobile-ux-v2/WP-15-anchored-sheet.md`).** No server
step: a frontend-only prototype that is off for everybody unless the address has `?layout=sheet` (`?layout=tabs` turns it off
again). The switch is `FEATURE_MAP_SHEET` in `deploy/selfhost/.env` (`false` removes the code path at the next frontend build,
which `update.sh` runs, and the parameter is then ignored; unset or anything else honours the parameter).

**Frontend note, trip documents (mobile UX WP-19, `docs/design/mobile-ux-v2/WP-19-trip-documents.md`).** No server step and no
migration: the tickets, QR codes and PDFs a person attaches to a trip are kept in the browser of that phone (IndexedDB) and
never reach the server. The switch is `FEATURE_TRIP_DOCS` in `deploy/selfhost/.env` (`false` removes the Documents section,
the Today entry and the sign-out warning at the next frontend build, which `update.sh` runs; unset or anything else leaves
it on). Off, documents already on a phone stay there untouched and come back when it is on again.

**Frontend note, create a trip by where you are going (audit 2026-12-12, REF-03 and UX-03).** No server step and no migration:
the create dialog searches the place with the same geocoder the editor uses, then calls the same two endpoints as before
(`POST /api/trips`, then `POST /api/trips/:id/destinations`). The switch is `FEATURE_DEST_FIRST` in `deploy/selfhost/.env`
(`false` brings back the name-first form at the next frontend build, which `update.sh` runs; unset or anything else leaves it on).

**Frontend note, motion v2 (audit 2026-12-12, motion system, `docs/design/MOTION-SYSTEM.md`).** No server step: short same-document
View Transitions when a day tab changes, a stop is dropped in a new place in the editor's route and a sheet is closed. Opt-in: the
switch is `FEATURE_MOTION_V2` in `deploy/selfhost/.env` (`true` turns it on at the next frontend build, which `update.sh` runs;
unset or anything else leaves every change instant, as before). Reduced motion and browsers without View Transitions never see it.

**Frontend note, trip colour from its cover (opt-in; `docs/design/COVER-THEME.md`).** No server step and no migration: the
browser reads the uploaded cover it already shows, takes one colour from it and keeps it on the device. The switch is
`FEATURE_COVER_THEME` in `deploy/selfhost/.env` (`true` turns it on at the next frontend build, which `update.sh` runs; unset or
anything else keeps the default colours).

**Frontend note, place bank (docs/design/PLACE-BANK.md).** Ideas without a day in the trip editor: the backend part (table
`bank_places`, migration 0039, `/api/trips/:id/bank`) ships always and the migrator applies it; the editor shows it only when
`FEATURE_PLACE_BANK=true` in `deploy/selfhost/.env` (opt-in, off by default, read at the next frontend build, which `update.sh` runs).

**Invitations (docs/design/INVITATIONS.md).** Two switches, both off by default. `INVITE_EMAIL_ENABLED=true` (backend, read at
start) sends one e-mail to each invited address through the backend's own mail settings (the ones of the sign-in codes).
`FEATURE_INVITE_LINK=true` (frontend, read at the next build, which `update.sh` runs) shows the invite links in the share dialog;
the backend part (table `trip_invite_links`, migration 0040) ships always and the migrator applies it.

**Frontend note, DPoP proofs (docs/security/dpop-log-only.md).** `FEATURE_DPOP=true` makes the browser sign each API call
with a non-extractable key (RFC 9449 proof in a `DPoP` header); the backend checks and only logs them with `DPOP_MODE=log`
(set `DPOP_PUBLIC_ORIGIN` to the public origin). Both off by default; turn the backend on first. Nothing is refused either way.

**Frontend note, passkeys and step-up (roadmap 02 and 03).** `PASSKEY_SIGNAL=true` turns on the WebAuthn Signal API on the
profile page (the complete passkey list also needs the backend's `PASSKEYS_FROM_BACKEND=true`). `STEPUP_ACR=true` is the page
half of the backend's `STEPUP_REQUIRE_ACR`: turn both on together, only after the realm's step-up flow is live
(`docs/security/stepup-acr-runbook.md`). Both are opt-in, off by default, read at the next frontend build.
**Field Web Vitals (opt-in; `docs/practices/web-vitals-budgets.md`).** Two switches in `deploy/selfhost/.env`, both off:
`WEB_VITALS_BEACON_ENABLED=true` makes `/api/web-vitals` accept samples (otherwise 404), and `WEB_VITALS_BEACON=true` (10 % of
page loads, or a share between 0 and 1) builds the frontend that sends them. No table and no migration: each sample is one
`webvitals.sample` line in the backend log (page kind, navigation type, LCP, CLS, INP, FCP, TTFB; no address, no user).

**Frontend note, the map as a canvas (docs/design/MAP-CANVAS.md).** Day chips over the editor's map and "add here" by a long
press, a right click or the context-menu key. The place's name comes from `GET /api/geocode/reverse`, a route of the same
Nominatim proxy (same `NOMINATIM_CONTACT`, the same 1 request per second and per-user limits, cached for a day), so a
self-hosted Nominatim must also serve `/reverse` next to `/search`. The switch is `FEATURE_MAP_CANVAS` in `deploy/selfhost/.env`
(opt-in, off by default, read at the next frontend build, which `update.sh` runs). With `FEATURE_PLACE_BANK` on too, the ideas
show on the map as hollow squares.

**Proxy access log (what it keeps).** Caddy writes one JSON line per request to stdout, and Docker keeps
3 files of 10 MB for it (`x-logging` in `docker-compose.prod.yml`): the oldest lines are dropped, so the
retention is "the last 30 MB", about days on a quiet site. The line has the path but **never the query
string** (it can carry the OIDC `code`/`state` and the share `public_slug`) and, for a calendar
subscription, **not the token** (`/api/calendar/<token>.ics` is logged as `/api/calendar/`: the token in the
path is that link's only credential, see `docs/design/CALENDAR-SUBSCRIPTION.md`), no `Referer`,
`X-Forwarded-For` or Tailscale identity header, no `X-AI-Key` (the person's own model key on a planner agent
run; the filter names it `X-Ai-Key`, the canonical form Caddy matches case-sensitively), no query or fragment
in a `Location` response header (Keycloak's redirect back to the app carries the OIDC `code` there), no
source port, and the client address is cut to /24 for
IPv4 and /48 for IPv6 (`198.51.100.0`): enough to see a burst, not a person. Authorization and cookie
values are `REDACTED` by Caddy itself. `tests/caddy-access-log.test.sh` pins this with a real Caddy; what
it cannot show is the line Docker stores on your server (check one with `./scripts/compose.sh logs --tail=1 proxy`).

**Keycloak admin console**: see [Admin console](#admin-console) below.

---

<a id="admin-console"></a>
## Admin console

The console (`/auth/admin`) is the one place that can do **anything** in Keycloak. It is never
public: on the public name Caddy answers 404 for `/auth/admin*`, `/auth/realms/master*` and any `/auth`
path that contains `;`, **whatever header the request carries** (`caddy/snippets.caddy`, A3). Keycloak's
own port is published only on `127.0.0.1:28081` (`KC_ADMIN_PORT`), for the scripts.

**Why an SSH tunnel does NOT give a working console (measured).** Through
`ssh -L 28081:127.0.0.1:28081`, `http://127.0.0.1:28081/auth/admin/master/console/` loads, but its
embedded settings mix two origins: `authUrl` / `adminBaseUrl` come from `KC_HOSTNAME_ADMIN` while
`authServerUrl` / `serverBaseUrl` are the master realm's frontend URL (by default the PUBLIC URL
`https://<PUBLIC_HOST>/auth`, from `KC_HOSTNAME`). `keycloak-js` therefore loads the "3p-cookies" iframe and
runs the OIDC login against the public URL, where Caddy answers 404 for `/auth/realms/master*`. The browser
ends with `Timeout when waiting for 3rd party check iframe message`. The tunnel is fine for `curl` and the
scripts, not for the browser console. Two ways in:

1. **From a device on your tailnet, on a tailnet-only port** (option A, below): ON by default, active once
   you set your login, run `tailscale serve` for that port and set the master realm's Frontend URL.
2. **`kcadm.sh` inside the container**: always available, needs no setting (below). It is also the
   break-glass path when the console cannot sign in.

Second factor for the console accounts: `docs/security/mfa-master-realm.md` (OTP or passkey required for
every admin of the master realm, opt-in, with the break-glass account and rollback).

### Option A: console from your tailnet (`KC_ADMIN_VIA_TAILSCALE`)

```
 tailnet device (user-owned, not tagged)
   │  https://<PUBLIC_HOST>:9443/auth/admin/      (KC_ADMIN_TAILNET_PORT; never Funnel)
   ▼
 tailscale serve --https=9443  ──► 127.0.0.1:28082 (KC_ADMIN_PROXY_PORT)
                                     │
                         proxy, Caddy site :8081 (tailnet-only listener)
                         Tailscale-User-Login == your login ? → keycloak:8080 : 404
```

`tailscale serve` adds the headers `Tailscale-User-Login` and `Tailscale-User-Name` to requests from a
user on your tailnet. The proxy has a **separate** Caddy site (`:8081`), published only on
`127.0.0.1:KC_ADMIN_PROXY_PORT` (28082) and exposed by `tailscale serve --https=KC_ADMIN_TAILNET_PORT`
(9443), never by Funnel. That site serves the console, the master realm and `/auth/resources/*` only to
requests whose `Tailscale-User-Login` equals your login; everything else gets 404. The public site
(Funnel, port 443) never reads that header: it answers 404 for the console and the master realm in every
case. Caddy deletes every `Tailscale-*` header from what it forwards to the backend and Keycloak.

**Default and fail-safe behaviour.** `KC_ADMIN_VIA_TAILSCALE` unset (or empty) means `true`. What happens then:

| Situation | Result |
|---|---|
| `true` (or unset) and `KC_ADMIN_TAILSCALE_LOGIN` set | gate ON: on the tailnet listener the user with that login gets the console, everyone else 404; the public URL is 404 for everyone; `KC_HOSTNAME_ADMIN` = `https://<PUBLIC_HOST>:9443/auth` |
| `true` (or unset) and the login empty | nothing aborts (`deploy.sh`, `update.sh`, `keycloak-apply.sh` keep working); the console stays closed for everyone (404), no login matcher is generated; `deploy.sh`, `status.sh` and `smoke.sh` print a `[WARN]` that the login is missing |
| `true` (or unset) with `HOST_MODE=subdomains` | not applicable (needs Tailscale serve): treated as off, with a `[WARN]` |
| `false` | off: 404 for everyone, `KC_HOSTNAME_ADMIN` stays `http://localhost:28081/auth` |
| a typo (`yes`, a malformed login) | refused with a message naming the setting |

`deploy.sh` refuses `KC_ADMIN_TAILNET_PORT` equal to 443, 8443 or 10000 (the ports Funnel can open) and the
same port in two of `PROXY_PORT`, `KC_ADMIN_PORT` and `KC_ADMIN_PROXY_PORT`.

While the gate is ON, every `smoke.sh` run (on the server and with `--public-only`) prints a fixed
`[WARN] MANDATORY until you have run it: the forged-header test from OUTSIDE the tailnet ...` with the exact
command. Once the external test passed, record the day with `FORGED_HEADER_TEST_DONE=YYYY-MM-DD` in `.env`
(or in the environment of `--public-only`): the WARN becomes an `[ OK ]` line with that date. A value that is
not a real date fails the run; unset brings the reminder back (do that after changing the gate, the Funnel,
the serve or the proxy, and repeat the external test).

**Enable** (single-host / Funnel only; the full runbook with rollback is
`docs/security/ola3-infra-runbook.md`, section 3):

```bash
# 1. Your login exactly as the Tailscale admin console (Machines / Users) shows it,
#    e.g. you@example.com. Several: a@example.com,b@example.com (no spaces).
# 2. In deploy/selfhost/.env (the first line is the default; it may stay unset):
KC_ADMIN_VIA_TAILSCALE=true
KC_ADMIN_TAILSCALE_LOGIN=you@example.com
# KC_ADMIN_PROXY_PORT=28082 and KC_ADMIN_TAILNET_PORT=9443 are the defaults.
# 3. Apply (recreates the proxy, because Caddy reads its snippets only at start, and Keycloak):
ss -ltn | grep -E ':(28080|28081|28082)\b'   # 28082 must be free (or ours)
./scripts/deploy.sh --no-build
# 4. Expose the listener inside the tailnet only (never `tailscale funnel` on 9443 or 28082):
sudo tailscale serve --bg --https=9443 http://127.0.0.1:28082
tailscale serve status    # 9443 -> http://127.0.0.1:28082, and 443 -> 127.0.0.1:28080 as before
tailscale funnel status   # Funnel only on 443
# 5. Master realm Frontend URL = the tailnet URL (the console signs in on its realm's frontend URL, and the
#    public one is 404 for master). Not managed by Terraform; done with kcadm.sh in the container:
docker exec -it travelmap-keycloak /opt/keycloak/bin/kcadm.sh config credentials \
  --server http://localhost:8080/auth --realm master --user <OWNER_ADMIN_USERNAME>   # prompts for the password
docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh update realms/master \
  -s 'attributes.frontendUrl=https://<PUBLIC_HOST>:9443/auth'
# 6. On the SERVER: master issuer, smoke and status
curl -s http://127.0.0.1:28081/auth/realms/master/.well-known/openid-configuration \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["issuer"])'   # https://<PUBLIC_HOST>:9443/auth/realms/master
./scripts/smoke.sh && ./scripts/status.sh
# 7. Prove spoofing does not work: from OUTSIDE the tailnet (phone on mobile data, Tailscale OFF, or any
#    other network) - 404 for "no header" and for a forged header, and port 9443 does not exist there:
KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=you@example.com PUBLIC_HOST=<PUBLIC_HOST> ./scripts/smoke.sh --public-only
curl -sk -o /dev/null -w '%{http_code}\n' --max-time 10 https://<PUBLIC_HOST>:9443/auth/admin/   # 000
# 8. Only then: on a device with Tailscale ON open https://<PUBLIC_HOST>:9443/auth/admin/ (realm master,
#    your OWNER_ADMIN_* account). No SSH tunnel.
```

`smoke.sh` on the server must show, without `FAIL`, "admin console and master realm: 404 on the public URL
and the local proxy even with the owner's Tailscale-User-Login; on the tailnet admin listener 404 without
it, served with it" and "master realm issuer is the tailnet admin URL" (a `[WARN]` while step 5 is missing).
On a laptop without `.env`, the command in step 7 is all it needs (`curl`, `python3`). If it prints `FAIL`
for "FORGED header", turn the feature off (below) and treat it as a security problem.

**Turn off**: `KC_ADMIN_VIA_TAILSCALE=false` (deleting the lines is NOT enough: unset means true), then
`./scripts/deploy.sh --no-build`, `sudo tailscale serve --https=9443 off`, and empty the master Frontend URL
(`kcadm.sh update realms/master -s 'attributes.frontendUrl='`; the issuer goes back to the public URL). The
console is then closed for everyone and `kcadm.sh` keeps working.

**What changes in Keycloak.** With the setting on, `KC_HOSTNAME_ADMIN` becomes
`https://<PUBLIC_HOST>:9443/auth` and Keycloak receives that host and port in `X-Forwarded-*` on the
listener, so the console page, its login (master frontend URL) and the 3p-cookies iframe share one origin.
The scripts (`keycloak-apply.sh`, `backup.sh`, `status.sh`, `add-user.sh`, `smoke.sh`) keep talking to
`127.0.0.1:28081` and do not use `hostname-admin`. The realm `japan-trip` and its issuer do not change.

**Verified vs assumed (read before relying on it).**

- Verified in this repository (stubs and a real Caddy binary, no Docker, no Tailscale): the public site never
  imports the gate nor reads `Tailscale-User-Login`; every admin and master path, with forged headers and
  spelling variants (including `;` matrix parameters), is 404 there without reaching Keycloak; `:8081` is
  bound only on `127.0.0.1`; the tailnet listener requires the exact login; port validations.
- From the Tailscale documentation (kb/1312 Serve): Serve adds the identity headers for tailnet traffic and
  removes client-sent copies. A `--https=9443` serve is tailnet-only unless Funnel is turned on for it,
  which this kit never does. **Not verified against a live Tailscale and Keycloak**: that the console
  completes its login end to end on `:9443` with the master Frontend URL set (step 8 checks it; rollback above).
- **Assumed**: a tailnet device resolves `<PUBLIC_HOST>` to the server's tailnet address (MagicDNS), so its
  requests reach `tailscale serve`; check `tailscale ping <PUBLIC_HOST>`.
- Tags: Serve does not populate the headers for traffic from tagged devices; use an untagged, user-owned device.
- Matching is exact and case-sensitive (Caddy `header` matcher); copy the login as Tailscale shows it.

### Always available: `kcadm.sh` in the container

```bash
docker exec -it travelmap-keycloak /opt/keycloak/bin/kcadm.sh config credentials \
  --server http://localhost:8080/auth --realm master --user <OWNER_ADMIN_USERNAME>   # prompts for the password
docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh get users -r japan-trip --fields username,email,enabled
docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh get realms --fields realm,enabled
docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh update users/<id> -r japan-trip -s enabled=false
```

(The container name is `<COMPOSE_PROJECT_NAME>-keycloak`, `travelmap-keycloak` by default. Realm settings
belong in Terraform, as below.)

**Your account (managed by Terraform).** In `.env` choose your own login:

```bash
OWNER_ADMIN_USERNAME=legion-owner          # 3-64 chars: a-z 0-9 . _ -  (not "admin")
OWNER_ADMIN_PASSWORD=<a long passphrase>   # 14+ characters, yours; not the username
OWNER_ADMIN_EMAIL=                         # optional
./scripts/keycloak-apply.sh                # plan shows keycloak_user.owner_admin + keycloak_user_roles.owner_admin_roles
```

Terraform creates that user in the **master** realm with the realm role `admin`, `temporary = false`,
e-mail marked verified, no required actions. Keycloak's `admin` role is a composite that includes every
realm's `realm-admin`, so this account can run any console action on `master`, `japan-trip` and any realm
created later (create/delete realms, clients, users, flows, events, server info...). A user inside
`japan-trip` could not do that (it cannot even sign in to the master console), which is why the earlier
realm-level variant was replaced. Empty `OWNER_ADMIN_*` = no account (only the bootstrap `admin`).
Setting only one of the two stops `keycloak-apply.sh` with a message.

**Sign in** (option A on): `https://<PUBLIC_HOST>:9443/auth/admin/` from a device on your tailnet; user
`OWNER_ADMIN_USERNAME`, password yours (master realm). The realm picker at the top left switches to
`japan-trip`. If the first sign-in asks you to complete a profile, fill it in (no mail is sent).
Without option A use `kcadm.sh` (above).

**Where the password lives (read this once).** `initial_password` is applied only when the user is
*created*. It is also written, in clear text, to Terraform state (`deploy/selfhost/state/terraform/keycloak`;
the scripts force mode 700 on the directories and 600 on the state files, and `backup.sh` includes them,
so keep backups private). Whoever can read that state or `.env` has the password. Consequences:

- **Rotate** in the console: *master* realm → Users → your user → Credentials → Reset password (untick
  *Temporary*). Terraform does not revert it, and editing `OWNER_ADMIN_PASSWORD` in `.env` afterwards does
  nothing. The old value stays in state and `.env` as a stale secret; for a stricter set-up use a throw-away
  value in `.env`, change it in the console right after the first apply, and then the state holds only that
  throw-away value. Do not store the real password anywhere in the repo.
- **Add a second factor** in the account console for that user
  (`https://<PUBLIC_HOST>:9443/auth/realms/master/account`, same tailnet-only listener), and require one for
  every admin with `docs/security/mfa-master-realm.md`.
- If a user with that name already exists in master (made by hand), the apply fails with 409: rename it
  in the console or choose another `OWNER_ADMIN_USERNAME`.

**The bootstrap `admin` account.** `KC_ADMIN_PASSWORD` (64 random hex characters from `gen-secrets.sh`)
creates the user `admin` on first start, and **`keycloak-apply.sh` logs in with it**. This kit never disables
it automatically. Do not disable, delete or rename it, nor change its password without updating
`KC_ADMIN_PASSWORD` in `.env`, or every later apply fails. Disabling it is a manual step you may take only
after you also change `keycloak-apply.sh` to use another admin; until then its strength (generated) and the
gate on the console (404 publicly; tailnet-only listener when option A is on) are the protection. It is
also the break-glass account of `docs/security/mfa-master-realm.md`: scripts sign in with it by direct grant,
which a browser-flow second factor does not touch. Never create accounts named `admin`/`administrator` with a guessable password
(the Terraform variable refuses the name `admin`).

**What NOT to do**

- Do not publish the console: no Funnel/Cloudflare/Caddy route to `/auth/admin` or the master realm other than option A's tailnet-only listener, no `tailscale funnel` on 9443 or 28082, no
  `KC_ADMIN_PORT` bound to `0.0.0.0`, no `ports: "28081:8080"` without `127.0.0.1:` (a shell test pins the
  compose line and the Caddy rule). From outside, `https://<host>/auth/admin/` must answer 404.
- Do not change realm settings (flows, session lengths, clients, password policy) in the console: the next
  `keycloak-apply.sh` reverts them. Edit `terraform/keycloak` or `.env`. Managing *users* (disable, reset a
  passkey, delete an account) is fine.
- Do not remove or blank `OWNER_ADMIN_*` in `.env` to "log out": the next plan would delete the user
  (the apply stops until you read the plan and pass `ALLOW_DESTROY=1`). To remove the account on purpose, do exactly that.
- Do not put the password in a Terraform var file, a commit, a chat or a screenshot; do not run
  `terraform` by hand with it on the command line.
- Do not set `KC_ADMIN_TAILSCALE_LOGIN` and then skip the external spoof test (step 7): the gate is on by default.

**Optional hardening of the tailnet side**: make SSH reachable only from Tailscale
(`ufw allow in on tailscale0 to any port 22` and deny it elsewhere, or use Tailscale SSH), restrict who is on the tailnet (the gate trusts every device of the listed login), and turn on
*Brute force detection* for the master realm (Realm settings → Security defenses) in the console; the kit
manages only the `japan-trip` realm (plus, only with `MASTER_PASSKEYS_ENABLED=true`, the master passkey
settings below), so the other master settings are yours.

<a id="console-passkey"></a>
### Passkey for the console (opt-in, `MASTER_PASSKEYS_ENABLED`)

Lets the master realm (the admin console and the master account console) accept a passkey **in addition
to** the password. Default `false`: with it unset nothing about master is read, planned or changed.

**What it manages (`terraform/keycloak/master-passkeys.tf`).**

1. The master realm's *Passwordless policy* (rpId = `PASSKEY_RP_ID`, i.e. `PUBLIC_HOST`, the `.ts.net` host
   you open the console on; user verification required; discoverable credential; any authenticator,
   platform or security key; "Enable passkeys" off). No variable of its own: one Keycloak host serves every realm,
   so master uses the same `webauthn_rp_id` as `japan-trip`. Production refuses `localhost` at plan time.
2. A master browser flow `master-browser-passkey` (username, then passkey **or** password, each only when the
   user has that credential), bound as the master browser flow.

Nothing else: no user, no required action, no direct-grant flow, no other realm setting.

**Why the master realm is imported.** The provider has no stand-alone resource for the WebAuthn policy; it is
an attribute of `keycloak_realm`, which writes the *whole* realm on every update. So the realm is adopted with an
`import` block and `lifecycle.ignore_changes` lists every attribute and block of the provider's realm schema
(provider 5.10.0) except the passwordless policy: `access_code_lifespan*`, `access_token_lifespan*`, themes,
`attributes`, all `*_flow`, client-scope defaults, `display_name*`, device-code settings, `enabled`,
`internationalization`, offline/SSO/client session lifespans and remember-me, `organizations_enabled`,
`otp_policy`, `password_policy`, `refresh_token_max_reuse`, registration and e-mail settings, `revoke_refresh_token`,
`security_defenses`, `smtp_server`, `ssl_required`, `user_managed_access`, `verify_email`, `web_authn_policy`
(the 2FA policy). Those keep the values the server has. Only the passwordless-policy block is spelled out in full
(every field of it is optional and not computed, so an omitted one would be sent empty), and
`terraform_deletion_protection = true` makes the provider refuse to delete master.

**No lockout, by construction.**

- The bootstrap `admin` (and your `OWNER_ADMIN_*` user) have a password and no passkey: their branch is the
  password form, exactly as before. The passkey is only offered to a user who already registered one, with
  "Try another way" back to the password.
- `keycloak-apply.sh`, `backup.sh`, `status.sh`, `add-user.sh` and `kcadm.sh` log in with client `admin-cli`
  and `grant_type=password` (the **direct grant** flow). That flow is not bound or edited here, so scripts
  do not depend on the browser flow at all.
- Terraform binds the flow only after every execution exists, and the realm update runs before the binding.
- Nothing queues a "register a passkey" required action: you enrol it yourself, after signing in with the password.

**Limits you accept.** The flow has no OTP step. If you enrolled an authenticator app for a master user, that
user would sign in with the password alone while this is on: check master console → Authentication → Flows →
`browser` first; a passkey with user verification is itself two factors. Passkeys are bound to `PUBLIC_HOST`: open the console
on exactly that host.

**Enable (on the server, in `~/travelmap/deploy/selfhost`).**

```bash
# 0. Be able to get in WITHOUT the new flow before touching anything (the rollback in step 6 needs it):
#    note KC_ADMIN_PASSWORD from .env is the bootstrap admin; the commands in "Always available: kcadm.sh" work with it.
# 1. In .env (PASSKEY_RP_ID must resolve to PUBLIC_HOST, check: ./scripts/status.sh):
MASTER_PASSKEYS_ENABLED=true
# 2. Read the plan, change nothing:
./scripts/keycloak-apply.sh --dry-run
sed -n 1,200p state/terraform/keycloak/plan.txt
```

The plan must show **only**: `keycloak_realm.master["master"]` *will be imported* and *updated in-place* with
changes **only inside `web_authn_passwordless_policy`** (in practice the only line there is `relying_party_id` from null to your host; the first real plan, 2026-10-24, matched the live policy otherwise) and `terraform_deletion_protection` false to true (a Terraform-side flag, nothing is sent to Keycloak for it), plus the new `master-*` flow objects and
`keycloak_authentication_bindings.master_browser_flow`. If it shows any other attribute of the master realm changing
(or any destroy), stop and do not apply: send the plan. If the live passwordless policy differs from the values in
`master-passkeys.tf` (see master console → Authentication → Policies → Passwordless Policy), copy the live values
into that block first so the apply does not change what you do not want changed.

```bash
# 3. Apply (asks for confirmation; --yes skips it):
./scripts/keycloak-apply.sh
# 4. Test in a PRIVATE window on a tailnet device, keeping your current console tab open:
#    https://<PUBLIC_HOST>:9443/auth/admin/  -> username -> password form -> console.   (password still works)
# 5. Register the passkey (optional, any time): https://<PUBLIC_HOST>:9443/auth/realms/master/account/
#    -> Signing in -> Passwordless -> Set up a passkey. If the button is missing, enable the required action:
#    master console -> Authentication -> Required actions -> "Webauthn Register Passwordless" (Enabled).
#    Then sign out and in again: the username page now leads to the passkey, "Try another way" to the password.
#    Register a passkey on two devices (or a security key) before relying on it.
```

**Rollback, fastest first (the password login never stopped working, so none of this needs a passkey).**

```bash
# 6a. Console: master realm -> Authentication -> Flows -> "browser" -> Action -> Bind flow -> "Browser flow".
# 6b. If the console is not usable, from the server shell (admin-cli password grant of the bootstrap admin):
docker exec -it travelmap-keycloak /opt/keycloak/bin/kcadm.sh config credentials \
  --server http://localhost:8080/auth --realm master --user admin      # password: KC_ADMIN_PASSWORD
docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh update realms/master -s browserFlow=browser
# 6c. Make Terraform agree: stop managing master, then drop the flow objects (needs ALLOW_DESTROY, it deletes
#     the master-* flows), after setting MASTER_PASSKEYS_ENABLED=false in .env:
docker run --rm -i --network host --user "$(id -u):$(id -g)" -v "$PWD/state:/state" \
  -w /state/terraform/keycloak -e HOME=/state/terraform/keycloak public.ecr.aws/hashicorp/terraform:1.9.8 \
  state rm 'keycloak_realm.master["master"]'
./scripts/keycloak-apply.sh --dry-run     # must list only master-* flow objects and the bindings as destroyed
ALLOW_DESTROY=1 ./scripts/keycloak-apply.sh
```

Leaving the passwordless policy as Terraform set it is harmless (it only matters to users with a passkey).
Remove a registered passkey in the master console: Users -> the user -> Credentials -> delete.

**Verified vs not.** Verified offline (`terraform test`, mock provider; shell tests with stub terraform): off by
default, the plan contents, the `localhost` refusal, the flow layout and the `MASTER_PASSKEYS_ENABLED` wiring. **Not
verified (needs the real Keycloak 26.8.1)**: that import plus `ignore_changes` writes the live master attributes
back unchanged (the plan in step 2 is the check), that the password-only admin reaches the password form, that
the provider resets bindings when the binding is destroyed, and a real passkey registration on the `.ts.net` host.

---

## Smoke test (is the real site working end to end?)

`./scripts/smoke.sh` talks to the **running** site the way a browser does and
tells you whether it still works. It is read-only: it creates no data and no
accounts (the Keycloak login probes are short-lived sessions that expire by
themselves). Exit code 0 = all passed, 1 = at least one FAIL. It runs
automatically at the end of `update.sh` (a failure makes `update.sh` exit 1 and
print the problems; nothing is rolled back) and of `deploy.sh` (a failure only
warns, because on a first deployment the realm and Funnel come afterwards).
Skip it with `--no-smoke`. After a manual change, run it yourself:

```bash
./scripts/smoke.sh                                   # on the server, uses .env
PUBLIC_HOST=legion-server.tailad4a36.ts.net ./scripts/smoke.sh --public-only   # from a laptop, no .env
```

**What it checks**

| Step | Checks |
|---|---|
| 1 API | `/api/health/ready` = 200 `ready` through the local proxy and through the public URL |
| 2 Login pages | For **every** page in `LOGIN_REDIRECT_PAGES` (read from `frontend/src/auth/keycloak.ts` at run time, so it cannot drift) Keycloak serves the login form; an unregistered redirect (other host, or an unlisted page under the app path) is refused. Catches *Invalid parameter: redirect_uri* before a user does |
| 3 Realm | issuer is `https://<host>/auth/realms/japan-trip`; `Accept-Language: es` gets the Spanish login text and no header gets English (texts read from the theme `messages_*.properties`); sign-up is open only if `REGISTRATION_ENABLED=true` (it reports which; with `--public-only` and no `.env` it only reports); `/auth/admin/` and `/auth/realms/master` answer 403/404 publicly |
| 4 Protected API | `/trips`, `/users/me`, `/suggestions`, `/geocode` answer 401 without a token and with a forged token; `/health` stays public |
| 5 Headers and CORS | API: HSTS, `nosniff`, a Content-Security-Policy. Pages: HSTS (FAIL), `nosniff` (only a warning: GitHub controls it), a CSP on each login page without `'unsafe-inline'` in `script-src`. Preflight from `FRONTEND_ORIGIN` allowed (exact origin, not `*`), from `https://evil.example` refused |
| 6 Sign-in (optional) | Needs `SMOKE_USERNAME` and `SMOKE_PASSWORD`: real code + PKCE login, token endpoint CORS, `GET /users/me` and `GET /trips` with the token (200), a refresh-token round trip, logout (the refresh token is dead afterwards) |

**Reading the output.** One line per check, `[ OK ]`, `[WARN]` or `[FAIL]`,
like `status.sh`. If anything fails the last lines repeat each failure with a
`fix:` line (for example `./scripts/keycloak-apply.sh`). A skipped step 6 is a
warning, never a failure. Tokens, the password and codes are never printed and
never put on a command line (`curl --config` on stdin).

**Transient connection failures are retried.** Right after the containers restart, the Funnel/tunnel can
drop a connection for a few seconds (seen on the real server: three public checks failed with `HTTP 000`
while the local proxy answered 200). Every HTTP check therefore retries **only failed connections**
(curl exit code other than 0, or status `000`) up to 2 more times, 3 seconds apart, with a cap of 12 retries
per run. A real HTTP answer (404, 401, 403, 5xx, even an unexpected 200) is final and never retried. A check
that passes after retrying prints `[ OK ] ... (after N retries)` and counts as a warning (the link was flaky),
not a failure. One that still gets `000` fails with the usual message plus `connection failed after 3
attempts`. Every attempt keeps its own `--max-time`, and the credentials of step 6 are replayed from memory, never
put on a command line. Tuning (rarely needed): `SMOKE_RETRY_WAIT` (seconds between attempts, default 3; the tests
use 0) and `SMOKE_MAX_RETRIES`.

**Create the smoke user (once, to enable step 6).** Use a dedicated account, not
yours, with an address you can read (a plus address works: `you+smoke@gmail.com`).

1. `./scripts/add-user.sh you+smoke@gmail.com "Smoke Test"`
2. Open the e-mailed link, choose a long random password, and stop there. Do
   **not** add a passkey to this account: with a passkey the sign-in would ask for
   it and the script cannot answer (it fails with *sign-in ... did not reach the app*).
3. Put it in `.env` (mode 600): `SMOKE_USERNAME=you+smoke@gmail.com` and
   `SMOKE_PASSWORD=<the password>`. Run `./scripts/smoke.sh`; step 6 should be green.

The first run creates that user's row in the app database (what any first
sign-in does); it owns no trips. Delete the account in the Keycloak console
and remove the two lines to switch step 6 off.

**Not verified against the real server by the authors:** that GitHub Pages sends
`X-Content-Type-Options` (hence only a warning), the exact Keycloak 26 wording
of the error page for a refused redirect (the script also trusts HTTP 400),
and the sign-in flow with your real realm (tested against a fake stack only).
If one of these misfires, the script's FAIL line says which request answered what.

---

## Hosting the frontend on this server

HOST-FE-01. Design and security delta: `docs/design/FRONTEND-SAME-ORIGIN.md`.

**Why.** On GitHub Pages the app (`manudubo.github.io`) is cross-origin to Keycloak (your Funnel
name). keycloak-js `check-sso` runs Keycloak in a hidden iframe, and Safari/ITP and similar browsers
block the third-party cookies that iframe needs, so every page of a multi-page site re-establishes
the session ("checking your session") and that caused the mobile login loop in the Codex audit
(`docs/audits/mobile-session-passkey-2026-10-19.md`). Served from the same origin as `/auth` and
`/api`, the iframe is first-party, the session cookie is visible, and CORS disappears.

**What it is.** `FRONTEND_MODE=selfhost` in `.env`. `pages` (the default) is today's behaviour and
changes nothing. In `selfhost` mode (single-host only):

- `deploy.sh` builds the frontend into the proxy image (`deploy/selfhost/frontend/Dockerfile`:
  Vite, base `/`, `VITE_API_URL=/api`, `VITE_KEYCLOAK_URL=/auth`; no secret and no host name in the
  bundle) and Caddy serves it at `https://PUBLIC_HOST/` as its last handle, after `/api`, `/auth`
  (admin block, sign-up gate) and health, which are untouched. `update.sh` rebuilds it when the code
  changes (a cache hit when `frontend/` did not).
- Caddy: hashed `/assets/*` are `immutable` for a year; html, `sw.js` and `manifest.json` are
  revalidated on every load; no SPA fallback (an unknown path is a 404, with `/404.html` if the build
  has one); gzip/zstd; `nosniff`, `Referrer-Policy`, a minimal `Permissions-Policy`, HSTS (same value
  the API already sends for this host) and a CSP header with `frame-ancestors 'none'` (the page CSP
  itself stays the per-page `<meta>`, whose inline-script hashes a header cannot know).
- Keycloak: `https://PUBLIC_HOST/` becomes the primary frontend (`base_url`, redirect URIs for every
  page in `LOGIN_REDIRECT_PAGES` plus `silent-check-sso.html`, post-logout URIs, web origin). The old
  Pages site stays registered (its own base path `/tplan/`) and allowed by CORS while
  `FRONTEND_PAGES_ALSO=true` (default). `FRONTEND_ORIGIN_EXTRA` registers further frontends: space or
  comma separated exact https URLs, optionally with a `/path/`, e.g. `https://a.example.org
  https://b.example.org/app/`. Anything else (wildcard, http, upper case, query, credentials) stops
  `keycloak-apply.sh` and the plan.
- `smoke.sh` checks the same-origin pages, the home page (CSP, nosniff, frame-ancestors), a hashed
  bundle with an immutable cache, `sw.js`/manifest revalidation, `trip-edit.html`, 404s, that the old
  Pages site still logs in and is allowed by CORS, and has no CORS check for its own origin.
  `status.sh` has a Frontend section.

### Switching from Pages with no downtime

1. **Register both, still on Pages.** In `.env` set `FRONTEND_ORIGIN_EXTRA=https://<PUBLIC_HOST>`
   (the server's own name) and run `./scripts/keycloak-apply.sh`. Read the plan: it only adds redirect
   URIs, post-logout URIs and a web origin. Pages keeps working, nothing else moved.
2. **Build and start it.** Set `FRONTEND_MODE=selfhost` and run `./scripts/deploy.sh` (first build
   takes a few minutes; the proxy is recreated for a second). Funnel already points at the proxy. The
   Pages site is untouched and still logs in.
3. **Re-apply Keycloak.** `./scripts/keycloak-apply.sh`: the server is now primary and Pages an extra
   (an empty `FRONTEND_ORIGIN_EXTRA` is fine now).
4. **Test.** `./scripts/smoke.sh` (and from a laptop: `PUBLIC_HOST=<host> FRONTEND_MODE=selfhost
   ./scripts/smoke.sh --public-only`). Then open `https://<PUBLIC_HOST>/` on the phone that looped:
   sign in, move between pages: there should be no "checking your session" each time.
5. **Flip the users.** Tell people the new address. Optionally turn the Pages site into a redirect
   page that links to `https://<PUBLIC_HOST>/` (a one-file change in the Pages build; do it only when
   the server has run well for a while) and update the README and links.
6. **Retire Pages (optional, later).** `FRONTEND_PAGES_ALSO=false`, then `./scripts/keycloak-apply.sh`
   and `./scripts/deploy.sh --no-build`: the old origin is removed from Keycloak and CORS.

**Rollback:** `FRONTEND_MODE=pages`, `./scripts/deploy.sh`, `./scripts/keycloak-apply.sh`. The proxy
goes back to the stock Caddy image and Pages is primary again; it stayed registered as long as
`FRONTEND_PAGES_ALSO` was `true`, so nothing has to be re-added. Without that, put the Pages URL in
`FRONTEND_ORIGIN_EXTRA` first.

### What changes for people (two origins are two apps)

A browser keeps `localStorage`, IndexedDB, cookies, the service worker and installed PWAs **per
origin**. Nothing moves from `manudubo.github.io` to the server:

- **Installed PWA on the old origin** is a different app: install again from the new address (the
  old icon keeps opening Pages).
- **Lost on the new origin** (it starts empty): the theme and font choice, trip drafts and unsent
  edits kept in the browser, the "recent session" hint, the once-per-device passkey nudge (the nudge
  to create a passkey appears once more), per-account cached data, and the offline cache (filled again
  on the first visit).
- **Kept:** trips and accounts (server side), passkeys (bound to the Keycloak host, which does not
  change) and the Keycloak session cookie. Users sign in once on the new origin.

Tell users to finish edits before the switch; drafts on the old origin are still there if they go
back to Pages.

### Limits of what is verified

`deploy.sh` is the only thing that proves the Docker build of the proxy image, Funnel in front of the
real proxy, and the real Keycloak behind `/auth` for the frontend's silent check. The tests prove the
Caddy rules against a real Caddy with a fake dist (`deploy/selfhost/tests/frontend-static.test.sh`),
the bundle and service worker against that Caddy (CI job `e2e-selfhost`), and the scripts against
stubs (`scripts.test.sh`).

## Passkeys and the host name

Passkeys are tied to the host name of the login page (WebAuthn `rpId`). The kit
sets it to `PUBLIC_HOST` (single-host) or `auth.<DOMAIN>`. If that name ever
changes (renamed machine, new tailnet, switching to a domain), every
registered passkey stops working: users sign in with password or email code and
register a new passkey. Pick the final name before inviting people.

### Passkey-first sign-in (operator notes)

A browser that has used a passkey on the login page asks for it on load, with
no username typed; other browsers get the usual form with passkeys in the
e-mail field's autofill list. Design and per-browser behaviour:
`docs/design/PASSKEY-FIRST-LOGIN.md`.

To roll it out on an existing server, in this order:

1. Redeploy Keycloak so the new login theme is served (rebuild/restart the
   Keycloak image; the theme is copied in by `keycloak/Dockerfile`). No new
   Keycloak feature flag is needed.
2. Run `keycloak-apply` (Terraform) with provider 5.8 or newer (the lock file
   pins it; `terraform init` fetches it). It turns on realm passkeys and adds
   the `passkey-done` branch to the credential step. Both changes are
   additive and fail closed at every step of the apply. Check the plan: it
   should add 5 resources and update the realm's passkey setting; the two
   profile mappers must show no change (`add_to_token_introspection` is pinned
   false).
3. Nothing to do on the devices: the first passkey sign-in or registration on
   a browser stores the marker. Safari deletes script-written storage after
   about 7 days without a visit; that browser then simply shows the normal
   page until the next passkey sign-in.

Rollback: set `passwordless_passkeys_enabled = false` and re-apply; the theme
falls back to the plain form by itself.

Editing the login theme: Keycloak lets browsers cache theme files for 30
days, so every stylesheet and script is linked with a `?v=` version taken from
`jpAssetVersion` in `keycloak/themes/japan-trip/login/theme.properties`. After
editing anything under `login/resources`, run
`node tests/e2e/fixtures/idp-theme/asset-version.mjs --write` and commit the
result (a test fails otherwise). A new ES module imported by a theme script
must also be added to `jpModules` in the same file.

Forking with another site address: after editing `pagesOrigin`/`appBasePath` in
`config/deploy-defaults.json`, run `node tests/e2e/fixtures/idp-theme/app-url.mjs --write`
and rebuild the Keycloak image. That writes `jpAppUrl` into the same
`theme.properties`: the "Back to Japan Trip" / "Continue" link on pages Keycloak
shows without a client (already signed in, logout, expired link). A test fails
if the two drift apart.

---

## Open sign-up

By default only people you invite (`add-user.sh`) have accounts. Setting
`REGISTRATION_ENABLED=true` lets **anyone on the internet** create one from the
app's **Sign up** button. Read this section before turning it on.

**How a sign-up works**

1. The Keycloak form asks only for an e-mail address (it becomes the username)
   and, optionally, a name. No password.
2. Right after, the browser registers a **passkey** (Face ID, Touch ID, Windows
   Hello, Android). The account is usable only once that succeeds.
3. On the first visit the app asks for a **6-digit code** sent to that address.
   Until it is entered, the API answers `403 email_not_verified` to everything
   except the verification itself (backend; `users.email_verified_at`).
4. **No passkey possible** (old browser, shared PC) — at sign-up or later: the
   passkey page shows *"Can't use a passkey on this device? Get a code by email"*.
   It opens the app's `recover.html`; a code to the address sets a **password**
   (12+ characters, not the address) through the `travelmap-recovery` client.
   Users with both a passkey and a password get the other one under
   *Try another way* when one does not work.

**Risks and what limits them**

| Risk | Limit |
|---|---|
| Strangers use your server and your Gmail quota (~500 mails/day) | every sign-up costs a passkey or a mailed code; the backend's per-user/per-IP/per-address limits on code requests (table below; reCAPTCHA is optional); a **per-IP sign-up throttle** (10 submissions of the form per 15 minutes per address, [below](#sign-up-throttle)). It is per address: a botnet with many addresses is not stopped, so watch `./scripts/purge-unverified.sh` output and close sign-up if numbers jump |
| Someone registers **your** address first ("squatting") | they cannot use the API (no code), and `purge-unverified.sh` deletes never-verified accounts after `PURGE_UNVERIFIED_AFTER_HOURS` (24); the owner can also take the address back through e-mail recovery |
| Checking whether an address has an account | the sign-up form says "Email already exists." — the same information the sign-in page already gives (keycloak/README.md, "Username enumeration"). Recovery always answers the same |
| Password guessing | lockouts after 10 failures (Terraform refuses open sign-up with a laxer setting), 12-character minimum |
| The backend can set passwords | `travelmap-recovery` holds `manage-users`: whoever controls the backend can reset any password. Its secret lives only in `.env` (mode 600) and the backend reaches Keycloak on the internal network; the public URL blocks `/auth/admin`. Every use of the client is logged and counted, and a burst raises an alert ([Recovery client alert](#recovery-client-alert)) |

**reCAPTCHA is optional, and sign-up is validated without it.** With `RECAPTCHA_SITE_KEY` and
`RECAPTCHA_SECRET_KEY` empty, `REGISTRATION_ENABLED=true` plans, applies and works: nothing in the
scripts, the Terraform guards (`require_recaptcha` is `false` and the kit never sets it) or the tests asks
for a captcha. A shell test (`tests/scripts.test.sh`), a plan test (`terraform/keycloak/tests/guards.tftest.hcl`,
`production_registration_on_without_recaptcha_plans`) and the `register` phase of `tests/stack-e2e.sh` (no
captcha widget on the form) pin that. What holds the door instead, exactly:

| Control | Where | Value |
|---|---|---|
| No password at sign-up; the account is unusable until a passkey (or a mailed-code password) exists | Keycloak flow `registration-passkey` (`flows.tf`) | always |
| E-mail proven by a 6-digit code before the API answers | backend: `403 email_not_verified` (`verified-email.ts`) | production default (`REQUIRE_VERIFIED_EMAIL` empty) |
| Per-address throttle on the sign-up form | Caddy `forward_auth` -> backend `/internal/signup-gate` | 10 submissions / 15 min per address (`SIGNUP_THROTTLE_LIMIT`, `SIGNUP_THROTTLE_WINDOW_MIN`; IPv6 per /64) |
| Limits on mailing a code | backend rate limits (`middleware/rate-limit.ts`) | sign-in code: 6 per 15 min per user, 20 per hour per IP; e-mail verification: 6 per 15 min per user, 5 per hour per address, 20 per hour per IP; recovery: 3 per hour per address, 10 per hour per IP |
| Never-verified accounts are deleted | `purge-unverified.sh` via `purge-timer.sh` (hourly) | after 24 h (`PURGE_UNVERIFIED_AFTER_HOURS`), stops above 50 per run |
| Password guessing | Keycloak brute force detection | lockout after at most 10 failures (the plan refuses a laxer value while sign-up is open); 12-character password policy |
| Recovery path for people without passkeys | `travelmap-recovery` client (the plan refuses open sign-up without it) | always when sign-up is open |

Honest limit: nothing here stops a botnet with many addresses from creating throw-away accounts (each
costs a mail from your quota and is purged after a day). reCAPTCHA would add friction against that;
if the purge output jumps or Gmail's quota is hit, close sign-up (below) or add the keys.

**Turning it on (checklist)**

```bash
cd deploy/selfhost
nano .env                      # REGISTRATION_ENABLED=true   (leave RECAPTCHA_* empty, or set both)
./scripts/keycloak-apply.sh    # plan shows registration_allowed = true; apply
./scripts/deploy.sh            # restarts the backend with the recovery secret
./scripts/compose.sh restart proxy   # only if you changed SIGNUP_THROTTLE_*: Caddy reads snippets at start
./scripts/purge-timer.sh install
```

Then verify, in this order:

1. `./scripts/status.sh` ends with `All checks passed.`
2. `./scripts/purge-timer.sh status` shows the timer active; `./scripts/purge-unverified.sh` (dry run) runs
   without error and lists nothing unexpected.
3. From mobile data, open the app's **Sign up**: the form asks for the e-mail only, no password, no captcha box.
4. Sign up with a spare address: passkey prompt, then the 6-digit code mail, then the dashboard. Before entering
   the code the API must answer `403 email_not_verified` (the app shows the code page).
5. Throttle sees real addresses (the `SIGNUP_THROTTLE_LIMIT=2` test in the [Go-live checklist](#go-live-checklist)).
6. `https://<host>/auth/admin/` and `https://<host>/auth/realms/master` still answer 404 from outside.
7. A week later: `journalctl -u travelmap-purge-unverified.service` shows the timer running and counts that look
   like your real use.

Terraform refuses the change if brute-force lockouts are above 10 failures or the recovery client is
disabled. `RECAPTCHA_SECRET_KEY`, when you use it, only reaches Terraform through the environment, never a
file in the repository.

<a id="sign-up-throttle"></a>
**Sign-up throttle (per IP).** Keycloak has no limit on its registration form and the stock
Caddy image has no rate-limit module, so Caddy asks the backend before it forwards each
`POST .../login-actions/registration` (`forward_auth` to `backend:8787/internal/signup-gate`, an
internal path that the proxy never publishes). The backend counts submissions per client address
in a sliding window; over the limit, Caddy itself answers `429` with `Retry-After` and a short
text, and Keycloak never sees the request. Only the form submission is counted: loading the form,
signing in and the API are not affected.

| `.env` | Default (empty) | Meaning |
|---|---|---|
| `SIGNUP_THROTTLE_LIMIT` | 10 | submissions per address and window; `0` turns the throttle off |
| `SIGNUP_THROTTLE_WINDOW_MIN` | 15 | window length in minutes (1 to 1440) |

Apply with `./scripts/deploy.sh` (rebuilds and restarts the backend), then
`./scripts/compose.sh restart proxy`: Caddy reads its snippets only at start, and `docker compose up`
does not recreate it when only the mounted files changed. What to know:

- **The address.** Behind Tailscale Funnel the kit assumes `tailscaled` appends the visitor's address to
  `X-Forwarded-For` (the same assumption the API rate limits make, `TRUSTED_PROXY_HOPS=2`; the test front
  in `tests/tls-front.Caddyfile` copies that behaviour). Caddy reads it right-to-left through the
  private-range proxies, so a forged leftmost entry buys nothing (`tests/signup-throttle.test.sh` checks it).
  IPv6 visitors count per /64. **If the Funnel did not pass the real address, every visitor would share one
  bucket**: with `SIGNUP_THROTTLE_LIMIT=2` for a minute, submit the empty sign-up form twice from your
  phone on mobile data, then once from the home Wi-Fi; if the Wi-Fi one says "Too many sign-up attempts",
  the address is not being passed through: set `SIGNUP_THROTTLE_LIMIT=0` and check `TRUSTED_PROXY_HOPS`.
  (`docker compose logs proxy` shows the `client_ip` it saw, cut to /24, enough to tell a Wi-Fi address from a mobile one.)
- **People behind one address** (office, school, mobile carrier NAT) share the limit. A form
  submitted with a mistake counts too, so 10 per 15 minutes allows a handful of people at once. A blocked
  address recovers by itself: blocked tries count as well, so after it *stops* it is let in again within
  two windows (30 minutes by default). Raise the limit for a group event, then lower it.
- **If the backend is down**, sign-up submissions fail with `502` (the form, sign-in and everything else
  keep working). The counters are in memory, so a backend restart forgets them.
- **Not covered**: many addresses (botnets, IPv6 /64 rotation inside a larger prefix), and abuse of the
  other Keycloak forms. The mail-sending steps keep their own limits (above). reCAPTCHA, if you add it, is another layer.
- Cloudflare Tunnel and `INGRESS=caddy` use the same snippets, so the throttle applies to every hosting mode.

**Purging never-verified accounts.** `purge-unverified.sh` lists Keycloak
accounts older than 24 h that are neither verified in Keycloak (invited
accounts are) nor in the app database, and with `--apply` deletes them and
their empty app row. It never deletes when it cannot ask the database, and
stops above 50 candidates (`--max`). The timer runs it hourly; logs:
`journalctl -u travelmap-purge-unverified.service`.

**Closing it again.** Set `REGISTRATION_ENABLED=false` and re-run
`./scripts/keycloak-apply.sh`: the **Sign up** buttons and the Keycloak "Register" link disappear and the
registration endpoint answers "Registration not allowed". Existing accounts keep
working. Leave the purge timer installed until the last unverified sign-ups are
gone, then `./scripts/purge-timer.sh remove`. To remove a specific account:
admin console (option A) or `kcadm.sh` → Users.

**Rotating the recovery secret.** Admin console → Clients →
`travelmap-recovery` → Credentials → Regenerate, then `./scripts/keycloak-apply.sh`
(it copies the new secret into `.env`) and `./scripts/deploy.sh`.

---

## Keeping people signed in

By default nobody is asked "Remember me" and a session ends after **30 minutes
idle** or **10 hours** in total. On a phone that means signing in again (a
passkey tap) often. You can opt in to longer sessions; nothing changes until
you set these in `.env` and run `./scripts/keycloak-apply.sh`:

| `.env` | Meaning | Default (empty) |
|---|---|---|
| `REMEMBER_ME` | `true` shows a **Remember me** checkbox on the login page | `false` |
| `SSO_SESSION_IDLE_REMEMBER_ME` | idle timeout when the box is ticked | none |
| `SSO_SESSION_MAX_REMEMBER_ME` | maximum session when the box is ticked | none |
| `SSO_SESSION_IDLE_TIMEOUT` / `SSO_SESSION_MAX_LIFESPAN` | the regular lifetimes (everyone) | `30m` / `10h` |

Values are seconds, minutes or hours (`30m`, `10h`, `720h`; no days). With
`REMEMBER_ME=true` both remember-me values are required, the remember-me idle
time must not exceed the remember-me maximum, and neither may be shorter than
the regular ones. Terraform refuses anything above **90 days (`2160h`)** in this
production setup.

**Trade-off:** a longer session means that a stolen phone that is *unlocked*, or
a shared computer, stays signed in to your trips for that long, and signing out
(or an admin ending the session in the Keycloak console) is how to end it early. Only people who tick the box get the
long session; leaving it unticked keeps the short one.

**Recommended if you want the phone to stay signed in** (30 days idle, 90 days max):

```bash
REMEMBER_ME=true
SSO_SESSION_IDLE_REMEMBER_ME=720h
SSO_SESSION_MAX_REMEMBER_ME=2160h
```

The login theme (`keycloak/themes/japan-trip/login/login.ftl` and
`login-username.ftl`) already renders the checkbox whenever the realm has
`rememberMe` enabled, so no frontend or theme change is needed.

### Refresh-token rotation (on by default)

Without rotation an old refresh token keeps working until the session ends, so a
copy that leaked from a device would too. With rotation (the default), every
refresh hands out a new refresh token and revokes the previous one; presenting a
revoked token ends the whole session (RFC 9700 section 4.14). A realm created
before this default keeps its old setting until you run
`./scripts/keycloak-apply.sh` again; to opt out, set `REVOKE_REFRESH_TOKEN=false`
in `.env` and run it:

| `.env` | Meaning | Default |
|---|---|---|
| `REVOKE_REFRESH_TOKEN` | `true` rotates refresh tokens, `false` keeps the old non-rotating tokens | `true` |
| `PASSWORD_CHANGE_MAX_AUTH_AGE` | Seconds since the last sign-in during which Keycloak's own password page opens without asking to sign in again (`0` = ask again once the sign-in is more than a second old) | `120` |
| `REFRESH_TOKEN_MAX_REUSE` | `0` to `3`: how often a used token is still accepted (empty = `1` while rotating) | empty |
| `SECURITY_NOTICE_EMAILS` | `true` mails the account when its password or a passkey is changed or removed on Keycloak's own pages (the backend already mails about the changes it makes itself); `false` removes the realm's e-mail event listener | `true` |

The app is safe with it: each browser tab does its own sign-in and keeps its
tokens in memory (tabs never share one), and the sign-in library sends one
refresh request at a time per tab. The one real hazard is a refresh whose answer
is lost on a bad mobile connection: the app would retry with the token Keycloak
already replaced, and with strict single use (`0`) that ends the session. The
default of `1` tolerates exactly one such retry; use `0` only if you accept
occasional sign-ins for the stricter setting. It is an in-place change to the
realm (the apply script still refuses to destroy anything); people who are
signed in stay signed in, and the first refresh after the change starts the
rotation.

### Upgrading Keycloak (runbook)

Research, risks and what was tested live: `docs/design/KEYCLOAK-UPGRADE.md`. The kit's
image is built from `deploy/selfhost/keycloak/Dockerfile` (`ARG KC_IMAGE`, a version tag,
not a digest); `git pull` brings the new tag, `deploy.sh` rebuilds it.

**A newer Keycloak migrates the database schema on first start. That is not reversible:
starting the old image on a migrated database is not a rollback.** The only way back is
to restore the database dump taken before the upgrade, together with the old image.

1. **Pre-checks.** `./scripts/status.sh` is green; disk has room for two dumps; pick a
   quiet moment (Keycloak is down for about a minute while it migrates). Write down the
   current commit (`git rev-parse HEAD`); it pins the running Keycloak version in
   `deploy/selfhost/keycloak/Dockerfile`.
2. **Backup (mandatory).** `./scripts/backup.sh`. It writes `keycloak.dump` (users,
   passkeys, sessions config; `pg_dump -Fc` of the `keycloak` database), `terraform.tar.gz`,
   `env` and checks each dump with `pg_restore -l`. Check the line `Backup complete:
   backups/<stamp>` and keep that stamp. The realm itself is rebuilt from
   `terraform/keycloak`; the dump is what holds users, passkeys and sessions.
3. **Pull.** `git pull --ff-only` (or `./scripts/update.sh`, which runs backup, pull, deploy
   in this order and shows pending Keycloak changes).
4. **Deploy.** `./scripts/deploy.sh`. It rebuilds the Keycloak image, restarts it and runs
   the schema migration; watch `./scripts/compose.sh logs -f --tail=100 keycloak` for
   `Migrating older model to 26.8.0` and `Keycloak 26.8.1 ... started`.
5. **Apply.** `./scripts/keycloak-apply.sh` (expect "No changes", or only the passkey
   setting described below).
6. **Verify.** `./scripts/status.sh`; sign in with password and with a passkey (an account
   enrolled before the upgrade, no username typed on the username page); sign in with
   Remember me ticked (if enabled); wait for a token refresh (or reload after the access
   token lifetime) and check you stay signed in (refresh rotation); change the password
   from the app (e-mail code, then the new password works); register a passkey; request a
   recovery or verification e-mail (`./scripts/mail-test.sh you@example.com`).
7. **Optional, after step 6 is green: discoverable credential.** Set
   `WEBAUTHN_DISCOVERABLE_CREDENTIAL=true` in `.env`, run `./scripts/keycloak-apply.sh`;
   an in-place realm update, existing passkeys keep working (tested). Leaving it `false`
   is also safe on 26.8.1 (the deprecated name still works; Terraform only prints a
   deprecation warning).

**Roll back** (any time after step 4, also if step 6 fails). The old image must never
start on the migrated database, so rebuild it first and restore the dump before it runs:

```bash
git checkout <commit from step 1>
./scripts/compose.sh stop keycloak backend
./scripts/compose.sh build keycloak           # the old image, not started yet
./scripts/restore.sh <stamp> --only keycloak  # restores keycloak.dump, then starts it
./scripts/keycloak-apply.sh                   # expect "No changes"
```

Everything created in Keycloak after the backup (sign-ups, passkeys, password changes) is
lost; the app database is untouched with `--only keycloak`. Then repeat step 6 on the old version.

---

## Identity hardening (v4.1, all opt-in)

Four Terraform changes of the v4.1 roadmap block (KC-EV-01, KC-BF-01, KC-UP-01, KC-POL-01). Each one is behind
a variable whose default reproduces what the realm has today, so a plain `./scripts/keycloak-apply.sh --dry-run`
on the real realm must show **no change at all** from them. None is wired to `.env` yet: to turn one on, create
`deploy/selfhost/state/terraform/keycloak/identity.auto.tfvars.json` (not touched by the script, loaded by
Terraform; it holds no secret) and run the dry-run again, for example:

```json
{ "store_security_events": true, "security_events_retention_days": 30 }
```

Read `state/terraform/keycloak/plan.txt` each time: the lines listed under every subsection below are the only
ones allowed; any destroy or replace means do not apply (the script already refuses without `ALLOW_DESTROY=1`).

### Events and retention (KC-EV-01)

| Variable | Default | Effect |
|---|---|---|
| `store_credential_events` | `false` | stores `UPDATE_CREDENTIAL` and `REMOVE_CREDENTIAL` for `credential_events_retention_days` (90) |
| `store_security_events` | `false` | stores `LOGIN`, `LOGIN_ERROR`, `REGISTER`, `REGISTER_ERROR`, `CODE_TO_TOKEN_ERROR`, `REFRESH_TOKEN_ERROR`, the two `USER_DISABLED_BY_*_LOCKOUT` types and the two credential types, for `security_events_retention_days` (30); supersedes the previous row |
| `store_admin_events` | `false` | stores admin events (who changed what in the console or Admin API) **without representation** (`admin_events_details_enabled` stays `false`: a representation can carry a client secret or the SMTP password) |

Keycloak has one expiry for user and admin events together, so `security_events_retention_days` also expires admin
events. Stored rows hold user id, client, IP and an error code, never a password or a token. `LOGIN` rows are
personal data (IP and user id): keep the 30 days or lower it.

- Dry-run with nothing set: no change to `keycloak_realm_events.security_notices`.
- Dry-run with `store_security_events`: one in-place update of `keycloak_realm_events.security_notices`:
  `events_enabled` false to true, `events_expiration` null to 2592000, `enabled_event_types` gains the types above.
  `events_listeners` must not appear in the diff.
- The security-notice e-mails keep working: the realm listeners (`jboss-logging`, and `email` while
  `SECURITY_NOTICE_EMAILS=true`) are the same whatever is stored, and which events the `email` listener mails is
  the server option `KC_SPI_EVENTS_LISTENER__EMAIL__INCLUDE_EVENTS` (credential changes only), not the realm's
  stored types. Check once after enabling by failing a sign-in on purpose: no mail must arrive.
- Reading the rows: console, Manage > Events (needs the owner's console login through Tailscale).
- Metrics: Keycloak's Prometheus endpoint is server configuration (`KC_METRICS_ENABLED=true`, served on the
  management interface, port 9000 by default in 26.x), not realm state, so Terraform does not enable it. If you
  turn it on, keep that port off the public proxy and reach it only from the tailnet. UNVERIFIED: the exact
  option names and port on 26.8.1 and a scrape through the kit's compose network.
- Roll back: remove the file entry and apply; Keycloak keeps already stored rows until they expire (or delete them
  in the console).

### Brute-force escalation and session limits (KC-BF-01)

| Variable | Default (= today) | Suggested for production |
|---|---|---|
| `brute_force_max_login_failures` | `10` in production | `10` (already enforced when sign-up is open) |
| `brute_force_max_failure_wait_seconds` | `900` | `900` to `3600` |
| `brute_force_failure_reset_seconds` | `43200` (12 h) | `43200` |
| `brute_force_max_temporary_lockouts` | `0` | `0`, or `5` only if you accept the risk below |
| `user_session_limit` | `0` (off, nothing added to the flow) | `5` (phone, laptop, tablet and a spare) |
| `user_session_limit_behavior` | `terminate_oldest` | `terminate_oldest` |

**Lockout risk of `brute_force_max_temporary_lockouts` above 0.** With `0` every lockout is temporary (60 s more per
failure past the threshold, at most the maximum wait) and ends by itself. Above 0, Keycloak 26 makes the lockout
permanent after that many temporary ones: the account stays locked until an admin unlocks it (console, Users, the
account, Unlock; or enable the user). Anyone who knows an e-mail address can trigger it, and a passkey-only account
has no self-service way back. The master realm has its own brute-force settings and is not touched. Never enable it
without checking first that the console opens from a tailnet device with the owner account. Keep `0` in a local
realm: the e2e suites fail sign-ins on purpose.

**Session limit.** `user_session_limit = N` adds the `user-session-limits` authenticator as the last REQUIRED step of
the `passkey-forms` subflow (`terraform/keycloak/session-limits.tf`, deliberately outside `flows.tf`). The username
form and the credential step (passkey or password, including a passkey used on the username page) run first, so it
limits every way in without touching the passkey branches; the SSO-cookie path creates no session and is not
counted. With `terminate_oldest` the new sign-in wins and the oldest session of that user ends: the old device sees
the app's "session ended" notice on its next token refresh. `deny` refuses the new sign-in with an error page;
do not use it without a way to end sessions (console, Users, Sessions).

- Dry-run with nothing set: no change from either feature.
- Dry-run with the lockout variables: one in-place update of `keycloak_realm.japan_trip`, only inside
  `security_defenses.brute_force_detection` (`max_temporary_lockouts`, `max_failure_wait_seconds`,
  `failure_reset_time_seconds`). Anything else in that realm diff: stop.
- Dry-run with `user_session_limit = 5`: exactly two additions, `keycloak_authentication_execution.user_session_limits[0]`
  and `keycloak_authentication_execution_config.user_session_limits[0]` (config `userRealmLimit` 5, `userClientLimit`
  0, `behavior` Terminate oldest session). No change to any existing flow resource.
- UNVERIFIED (needs a real Keycloak 26.8.1): the config keys and the two `behavior` strings (taken from Keycloak's
  `UserSessionLimitsAuthenticatorFactory`), that a passkey login on the username page still completes with the step
  in place, and whether a sign-in during the seconds between the execution and its config is refused with 500.
  Apply when nobody is signing in, then test a password sign-in and a passkey sign-in in a private window.
- Roll back the limiter: remove the variable and apply (the two resources are destroyed; that is the only destroy
  allowed in this plan, run with `ALLOW_DESTROY=1`). Roll back the lockouts: set `brute_force_max_temporary_lockouts`
  back to 0; accounts already permanently locked stay locked until unlocked in the console.

### User profile: the `avatar_url` and `preferences` claims (KC-UP-01)

**Finding (static read, not run against the real realm).** The profile mappers copy the user attributes
`avatar_url` and `preferences` into the id token and userinfo, but the realm's user profile declared only
`username`, `email`, `firstName` and `lastName` and unmanaged attributes are off, so Keycloak never stores or
returns those two attributes: both claims come out empty. Nothing is hurt today: the app keeps avatar and
preferences in its own database (`GET`/`PATCH /api/users/me`), the SPA reads only `sub`, `email`, `name` and
`preferred_username` from the token, and the backend's `extractUserInfo` (the only reader of the two claims, from the
access token, where they never appear: SEC-25) has no caller outside tests. Nothing in the repo writes the
attributes. UNVERIFIED on the live realm: decode an id token from the console's "Evaluate" tab to confirm the claims
are absent.

| Variable | Default (= today) | Effect |
|---|---|---|
| `user_profile_extra_attributes` | `off` | `admin_edit`: declares `avatar_url` and `preferences`, the user may view, only the admin edits (no new field on the registration form or the account console). `user_edit`: the user may also edit them |
| `user_profile_declare_locale` | `false` | also declares `locale` (view and edit for user and admin, values `en` and `es`) |
| `unmanaged_attribute_policy` | `null` (disabled) | stays disabled on purpose: `ENABLED` would let any signed-in user write arbitrary attributes through the Account API, and the two mappers turn attributes into claims |

Display names are `jpProfile*` message keys with English and Spanish texts in `keycloak_realm_localization`
(`user-profile.tf`); validators: 2048-character length, `https` URI for `avatar_url`, `en`/`es` for `locale`. The
default stays `off` because a user-editable declared attribute is rendered by Keycloak's registration page and
the account console, and the registration form is meant to ask only for the e-mail address.

- Dry-run with nothing set: no change.
- Dry-run with `admin_edit`: one in-place update of `keycloak_realm_user_profile.japan_trip` (two `attribute` blocks
  added after `lastName`; `group` and the four existing attributes unchanged) and two creations,
  `keycloak_realm_localization.user_profile_labels["en"]` and `["es"]`. With `declare_locale` one more attribute and
  one more text per locale.
- After applying, check in a private window: the registration page still shows only what it showed (e-mail and the
  two optional names); the account console's personal info page; a Spanish sign-in page (`?kc_locale=es`).
  UNVERIFIED: whether Keycloak 26.8.1 hides the new attributes on registration when the user can edit them
  (`user_edit`), whether an explicit `locale` replaces the built-in one and shows on registration, and whether the
  account console v3 resolves the realm-localized labels. If registration shows an unwanted field, go back to
  `off`: the in-place update is reversible and no data is lost.
- Roll back: set the variables back and apply; the localization texts are deleted and the profile returns to four
  attributes. Attribute values an admin already stored stay on the users (undeclared, invisible).

### Client policies and a dedicated scope for the frontend (KC-POL-01)

Four switches (the policy needs the scope), to enable one at a time (`terraform/keycloak/client-policies.tf` has the reasoning):

| Variable | Default (= today) | Effect |
|---|---|---|
| `frontend_dedicated_scope` | `false` | creates the client scope `japan-trip-frontend` with its own audience mapper and attaches it to the SPA client as a default scope |
| `frontend_default_scopes` | `acr basic email profile roles web-origins` | the default scopes the SPA client must keep; the provider resource is **authoritative**: scopes not in this list (plus the dedicated one) are detached |
| `frontend_full_scope_allowed` | `true` | `false` removes the deprecated full scope: the token stops carrying realm roles and every client role **except** `manage-account` and `view-profile` of the `account` client, which are mapped back to the SPA client because Keycloak's Account REST API needs them (below). The backend reads no role from the token (it checks `aud`, `azp` and the profile claims). Needs `frontend_dedicated_scope` |
| `client_policies_enabled` | `false` | **off by default; works in CI since 2026-11-07 and applied on the owner's realm on 2026-11-11, see "What CI verifies now"**: a client policy profile (`pkce-enforcer` with auto-configure, `secure-session`) applied by a policy to clients whose default scopes include `japan-trip-frontend`. Needs `frontend_dedicated_scope` |

The policy keys on the scope, not on "public clients", so it does not also catch the built-in `account-console`
client. The SPA already uses PKCE S256, `state` and a nonce, and its client already has
`pkce_code_challenge_method = "S256"`: the policy is defence in depth against a console edit, not a behaviour change.
The client's own audience mapper is kept (moving it would be a destroy, which the apply script refuses).

**Before the first apply with `frontend_dedicated_scope`:** open the console, `japan-trip` realm, Clients,
`japan-trip-frontend`, Client scopes, and compare the **Default** scopes with `frontend_default_scopes`. A create
plan cannot show a scope that will be detached, so this comparison is the only protection: if the console lists a
scope that the variable does not, add it to the variable.

- Dry-run with nothing set: no change.
- Dry-run with `frontend_dedicated_scope`: three creations, `keycloak_openid_client_scope.frontend[0]`,
  `keycloak_openid_audience_protocol_mapper.frontend_scope_audience[0]` and
  `keycloak_openid_client_default_scopes.japan_trip_frontend[0]`; nothing else.
- Then `frontend_full_scope_allowed = false`: one in-place update, `full_scope_allowed` true to false on
  `keycloak_openid_client.japan_trip_frontend`, and two creations, `keycloak_generic_role_mapper.frontend_scope_account_role["manage-account"]` and
  `["view-profile"]` (the account roles, see below); nothing else. Check after: sign in, then call the API (the trips list
  loads) and decode the access token in the console's Evaluate tab: `aud` contains `japan-trip-frontend`, `azp` is
  `japan-trip-frontend`, `email`, `name` and `preferred_username` are present, `realm_access` is gone and `resource_access` has only `account` with
  `manage-account`, `manage-account-links` and `view-profile`. **Then open the profile page and check that the passkey list loads.**
- **Why the token keeps those account roles.** The backend uses no role, but Keycloak's own Account REST API does: the profile page and the passkey
  campaign list the passkeys with `GET /realms/japan-trip/account/credentials` and the SPA's access token
  (`frontend/src/pages/profile.ts`, `modules/passkeyCampaign.ts`), and that API answers 403 without the account client's `manage-account` or
  `view-profile` role. With full scope on the token had them; with it off the first CI run showed "Could not load passkey list." on the profile page.
  `client-policies.tf` therefore maps exactly those two roles to the client when `frontend_full_scope_allowed = false` (no realm role, nothing from
  `realm-management`). `manage-account` is a composite, so its child `manage-account-links` is in the token as well. Adding or removing a passkey goes
  through the `kc_action` flow, which does not use the Account API. That is v1. IDP-03 v2 (`terraform/keycloak/account-roles-v2.tf`, off) keeps `view-profile` alone, which is all the GET needs:
  steps, order and rollback in `docs/security/api-audience-and-scopes.md`.
- Then `client_policies_enabled`: two creations, `keycloak_realm_client_policy_profile.frontend_hardening[0]` and
  `keycloak_realm_client_policy_profile_policy.frontend_hardening[0]`. Test a sign-in and a sign-up in a private window
  right after.
- Lockout risk: a wrong executor or condition could make every SPA sign-in fail with an authorization error, and the
  SPA is the way into the app. The master console is another realm and keeps working: disable the policy there
  (`japan-trip` realm, Realm settings, Client policies, Policies) or set `client_policies_enabled = false` and apply.
  A realm reset is not needed for any of these changes and none of them touches users or credentials.
- **What CI verifies now** (`scripts/ci/keycloak-flow.sh`, `tests/e2e/idp-spa-token.spec.ts`; a throwaway realm on the CI's Keycloak image, not yours). The CI
  realm is first applied with the defaults (what your realm has today), then `frontend_dedicated_scope` and `frontend_full_scope_allowed = false` are
  switched on together and the job reads the plan: it fails unless it is exactly five creations (`keycloak_openid_client_scope.frontend[0]`,
  `keycloak_openid_audience_protocol_mapper.frontend_scope_audience[0]`, `keycloak_openid_client_default_scopes.japan_trip_frontend[0]` and the two account-role
  mappings `keycloak_generic_role_mapper.frontend_scope_account_role["manage-account"]` and `["view-profile"]`) and one
  in-place update (`keycloak_openid_client.japan_trip_frontend`, `full_scope_allowed`), with no destroy or replacement. Then, on a real user and the real
  backend: the access token has `aud` (containing `japan-trip-frontend`), `azp`, `sub`, `email`, `email_verified`, `name`, `preferred_username`,
  `auth_time` and `locale`, has no `realm_access` and a `resource_access` with only the `account` client and exactly `manage-account`, `manage-account-links` and `view-profile`;
  with it, Keycloak's Account API answers 200 on the credentials list (the profile page's call); the same token, and the one a refresh gives, are accepted by
  `GET /api/users/me` and `GET /api/trips`; and the admin API lists the client's default scopes as exactly `acr`, `basic`, `email`,
  `japan-trip-frontend`, `profile`, `roles`, `web-origins`, with `offline_access` neither default nor optional. The specs run in the job "Run contract
  specs against the real stack".
- **`client_policies_enabled`: names fixed, verified in CI (2026-11-07) and applied on the owner's realm (2026-11-11).** The first CI run against Keycloak 26.8.1 (2026-11-04) answered
  `400 Bad Request: proposed client profile contains the executor, which does not have valid provider, or has invalid configuration`. The cause, found in the
  Keycloak source: the secure-session executor id is `secure-session` (it was `secure-session-enforcer`) and the `client-scopes` condition key is `scopes` (it was `scope`).
  With both corrected the CI applies the policy as the last step of the job (`scripts/ci/keycloak-flow.sh policy`): the plan must be exactly the two creations
  above, and `tests/e2e/idp-client-policy.spec.ts` and `tests/e2e/idp-spa-token.spec.ts` then run under it (a client with the frontend scope refuses a request without PKCE
  or without a nonce, one without the scope is not touched, and the SPA client still signs in and gets the same token). The app (keycloak-js) always sends PKCE S256, state and nonce;
  requests built by hand without them are refused, which is the point of the policy. To enable it on your realm: `./scripts/keycloak-apply.sh --dry-run` first (two creations
  and nothing else), apply, then sign in and sign up in a private window. The policy is defence in depth: the SPA client already has `pkce_code_challenge_method = "S256"`.
- **What stays for the owner:** (1) the CI compares against a fresh realm, not yours: open the console, `japan-trip` realm, Clients,
  `japan-trip-frontend`, Client scopes, and compare the **Default** list with `frontend_default_scopes` (a create plan cannot show a scope
  that will be detached); (2) read the `keycloak-apply.sh --dry-run` plan (the expected one is above) before every step; (3) apply the
  variables one at a time, as above; (4) a sign-in and a sign-up in a private window after each, and check the real console's Evaluate tab once; (5) after `frontend_full_scope_allowed = false`,
  open the profile page and check that the passkey list loads (CI does the same call, but your realm is the one that matters).
  Still unverified by CI: the Keycloak version of your server, a browser sign-in through the real login pages with the policy on (the specs
  sign in through them, for the SPA client, with the policy on, but not with keycloak-js itself), and anything specific to your existing users.
- **Roll back:** set the variables back and apply. Removing `frontend_dedicated_scope` **destroys** the scope, its mapper and the default-scope
  binding, so the apply script refuses unless you run it with `ALLOW_DESTROY=1` after reading the plan; then `frontend_full_scope_allowed` back to `true`, then the scope (the policy is not applied, see above). The client falls back to the realm's own
  default scopes.

<a id="product-events"></a>
## Product events and statistics

The backend keeps a small, privacy-first event log (`app_events`, migration 0015) so the owner can see whether the
app is used: sign-ups verified, trips created, shared and deleted, failed one-time codes and rate-limit hits. It is
not analytics: there is no page view, no tracking in the browser and no third party.

**What a row holds, and nothing else**

| Column | Content |
|---|---|
| `event_type` | one of `signup_verified`, `trip_created`, `trip_shared`, `trip_deleted`, `otp_failed`, `ratelimit` (a CHECK constraint refuses any other value) |
| `created_at` | the time |
| `actor` | HMAC-SHA256 of the Keycloak account id under `EVENTS_HMAC_SECRET`, 64 hex characters (a CHECK constraint refuses anything else), or `NULL` |

Never stored: IP address, e-mail, user agent, trip id or name, any free text. `actor` is `NULL` for flows with no
signed-in user (recovery, rate limits) and when no secret is set. Nothing links a row to the `users` table, and rows
are deleted after 90 days.

**Setup (owner, once)**

1. Generate a key and put it in `.env` (the file is yours; never paste it in chat): `EVENTS_HMAC_SECRET=` followed by
   the output of `openssl rand -hex 32`. At least 32 characters, or the backend refuses to start. Empty is allowed:
   events are then counted with no actor (so no "active users" figure). Do not change it later unless you accept that
   the weekly active-user count starts from zero (the same person hashes differently).
2. `./scripts/deploy.sh` (it runs migration 0015 and restarts the backend).
3. Install the retention timer: `./scripts/purge-timer.sh install events` (needs sudo), and preview it with
   `./scripts/purge-events.sh` (dry run; `--apply` deletes). The timer runs daily; `journalctl -u travelmap-purge-events.service`.

Recording is best effort: a failed write is logged (`appevents.write_failed`, with no values) and dropped, and it
never delays or fails a request. A flood cannot become a write flood either: each event type has a per-process
ceiling per minute (rate-limit events, 30).

### Owner statistics (`scripts/stats.sh`)

```bash
./scripts/stats.sh                    # last 14 days of events and errors, last 8 weeks of active users
./scripts/stats.sh --days 30 --weeks 12   # up to 90 days / 13 weeks: that is how long events are kept
```

Run it on the server. It prints, in UTC days and ISO weeks: (1) events per day by type, zero days included;
(2) active users per week, i.e. distinct pseudonymous actors, next to the events that carry no actor and so cannot be
attributed; (3) browser errors per day and the ten most frequent ones. It runs the files in `deploy/selfhost/sql/`
through `psql` in the Postgres container in a **read-only session** (`default_transaction_read_only=on`), and never
selects an actor value (it only counts distinct ones).

**Why a script and not an HTTP endpoint.** The admin console is reachable only because Caddy matches the
`Tailscale-User-Login` header that `tailscale serve` adds and strips it everywhere else. A statistics route in the
backend could use the same gate, but it would be one more route on the public listener whose safety depends on that
header check staying correct (and on nobody mounting it ahead of the check), for a number the owner reads a few times a
week while already logged in to the server. A script adds no surface at all: nothing new is reachable from Funnel or the
tailnet, there is no route to gate and no header to trust. The trade-off is that you cannot read it from a phone without
SSH; if that becomes a need, the gated route is the follow-up, and the SQL files are already what it would run.

`active_users` stays 0 until `EVENTS_HMAC_SECRET` is set (the script warns). Events from before it was set stay
unattributed, and a week mixing both counts only the attributed ones.

### Browser error reports

Uncaught errors in the browser (`window.onerror`, unhandled promise rejections) are sent to `POST /api/client-errors`
and stored in `client_errors` (migration 0016), so a broken page shows up without asking anyone to open the console.

- **What is sent and kept:** kind, a message (300 characters), a stack (2000 characters) and the page **path**. Never
  the query string or hash, a cookie, a token, the user agent, an IP or an account id. The reporter strips URL queries
  before sending and the backend strips and scrubs again (e-mail addresses, JWTs, bearer credentials, 6-digit codes;
  identifier-like path segments such as a share slug become `:id`). The database refuses a path containing `?` or `#`.
  This is the one table with text written by a browser, hence a separate table and the same 90-day retention.
- **Abuse limits:** the endpoint is public (an error can happen before sign-in), so it is capped: 10 reports per client
  per 15 minutes, 120 per hour in total, 8 KB per body, and a closed schema (any extra field is a 422). Worst case the
  table grows by about 120 rows an hour; the daily purge keeps it bounded.
- **Reporter rules (frontend):** at most 5 reports per page load, the same error once, never while offline, silent in
  development and in a build with no backend. **Opt-out:** Do Not Track, Global Privacy Control, or
  `localStorage.setItem('travelmap.errorReports', 'off')` in the browser console.
- **CSP and service worker:** nothing to change. The request goes to the API origin that `connect-src` already allows,
  and the service worker only handles GET requests.

**What the owner runs (once, after pulling this version):** `./scripts/deploy.sh` (it applies migrations 0015 and 0016
and restarts the backend; the frontend is rebuilt with it when `FRONTEND_MODE=selfhost`). The purge already covers
both tables (`./scripts/purge-events.sh`).

**Not verified yet:** nothing here has run against the real server; the first real events show up after the deploy.
A real browser error against the live site (open the console on the dashboard, run
`setTimeout(() => { throw new Error('test report') })`, then look for the row in `client_errors`) has not been tried.

---

## Rotating secrets

All secrets live only in `.env`. After any change run `./scripts/deploy.sh --no-build`.

| Secret | How |
|---|---|
| `OTP_SECRET` | `./scripts/gen-secrets.sh --rotate OTP_SECRET`, deploy. Pending email codes stop working (users request a new one). |
| `KC_ADMIN_PASSWORD` | Change it in the admin console (*master* realm → Users → admin → Credentials), then put the same value in `.env` (`keycloak-apply.sh` logs in with it). |
| `OWNER_ADMIN_PASSWORD` | Reset it in the console (*master* realm → Users → your user → Credentials). `.env` and Terraform state keep only the initial value; see [Admin console](#admin-console). |
| `APP_DB_PASSWORD` | `./scripts/gen-secrets.sh --rotate APP_DB_PASSWORD`, then `docker exec -it travelmap-postgres psql -U postgres -c "ALTER ROLE travelmap PASSWORD '<new value from .env>'"`, then deploy. |
| `KC_DB_PASSWORD` | Same with `--rotate KC_DB_PASSWORD` and `ALTER ROLE keycloak`. |
| `POSTGRES_SUPERUSER_PASSWORD` | `--rotate`, then `ALTER ROLE postgres PASSWORD '...'` (only used for admin tasks). |
| `SMTP_PASS` / `RESEND_API_KEY` | Create the new one at the provider, edit `.env`, deploy, `./scripts/keycloak-apply.sh` (Keycloak keeps its own copy), revoke the old one. |
| `KEYCLOAK_RECOVERY_CLIENT_SECRET` | Regenerate it in the admin console (*japan-trip* realm -> Clients -> `travelmap-recovery` -> Credentials), put the new value in `.env`, deploy. Recovery answers "try again later" until both sides match. |
| Cloudflare tunnel token | Dashboard → tunnel → refresh token, edit `.env`, deploy. |

Docker only reads the Postgres passwords on the very first start; that is why
the database passwords also need `ALTER ROLE`.

---

## Account recovery secrets and sign-up verification

Self-registration adds two backend settings (the Keycloak side - the
`travelmap-recovery` client, its service-account role and the sign-up theme -
is created by the realm setup, not here):

| Variable | Meaning |
|---|---|
| `REQUIRE_VERIFIED_EMAIL` | Empty = `true` in production. Accounts must confirm their e-mail with a 6-digit code before using the API (everything except `GET/PATCH /api/users/me`, `POST /api/auth/email-verify/*` and health answers `403 email_not_verified`). Existing users are marked verified by migration 0011. `false` only for a closed, invite-only deployment. Any other value is read as `true`. |
| `KEYCLOAK_RECOVERY_CLIENT_ID` | Confidential service-account client used to reset a password (default `travelmap-recovery`). It holds exactly one role, realm-management `manage-users`, scope-mapped onto the client (without that mapping its token carries no roles and every call is a 403). |
| `KEYCLOAK_RECOVERY_CLIENT_SECRET` | That client's secret. **Treat it like a database password**: whoever holds it can set any user's password. Keep it only in `.env` (mode 600), never in the frontend or the repo. Empty = account recovery is switched off (the endpoints answer 503). |
| `KEYCLOAK_ADMIN_URL` | Where the backend reaches Keycloak for that call. Default in the compose file `http://keycloak:8080/auth` (inside the compose network, not through the tunnel). On the Worker/standalone it defaults to `KEYCLOAK_URL`. Keep the `/auth` prefix if Keycloak runs with `KC_HTTP_RELATIVE_PATH=/auth`. |
| `RECOVERY_PASSKEY_POLICY` | Empty or `reenrol` (default): when the account has a passkey and no password, recovery sets no password; Keycloak e-mails a link (valid 15 minutes) to register a new passkey and every session ends (IDP-01). The realm needs working SMTP for that e-mail. `password` restores the old behaviour (the typed password is set). |

Recovery sends a code to the account's e-mail (same SMTP/Resend settings as the
login code) and, with the code, sets a new password in Keycloak. It does not
log or store passwords; codes are single-use, expire after 10 minutes and allow
5 guesses.

### Recovery client alert

Detection for the one powerful credential in the backend (RECOVERY-ALERT-01; the cheaper option of
`docs/design/DPOP-AND-RECOVERY-SCOPE.md` section 3.6. Narrowing the client with Keycloak fine-grained admin
permissions stays an optional spike, nothing here depends on it).

What the backend logs (JSON lines, no e-mail, password, secret or token; `user_ref` is only the first 8
characters of a user id and appears only for a signed-in password change):

| Event | Level | When |
|---|---|---|
| `recovery.client_used` | info | Each time the backend asks Keycloak for a `travelmap-recovery` token to reset a password (e-mail recovery: `operation=account_recovery`; signed-in change: `password_change`). Fields: `client_id`, `uses_in_window`, `window_min`, `total` |
| `recovery.client_anomaly` | warn | More than `RECOVERY_ALERT_THRESHOLD` uses inside `RECOVERY_ALERT_WINDOW_MIN` minutes; at most once per window |
| `recovery.keycloak_token_failed` | error | Keycloak refused the client's token (rotated or wrong secret, Keycloak down) |

| Variable (`.env`) | Default | Meaning |
|---|---|---|
| `RECOVERY_ALERT_THRESHOLD` | `5` | Uses per window above which the anomaly is logged; `0` = never. The recovery endpoints allow 3 per hour per address and 10 per hour per IP, so a handful of uses an hour is a person |
| `RECOVERY_ALERT_WINDOW_MIN` | `60` | Sliding window in minutes (1 to 1440) |

A value that is not a whole number or is out of range stops the server at startup (the Node wrapper
validates it). The counters live in the backend process (a restart resets them); the log lines are the record.

**See it:** `./scripts/logs-report.sh` (also part of `./scripts/status.sh`, which counts an anomaly in the last
24 hours as a failed check) prints counts of 5xx, 429, `auth.jwt_rejected`, slow requests and recovery client
use. Needs `jq`. `--since 1h`, `--file saved.log` (or `-` for stdin) and `--json` are available. 5xx, 429 and
slow-request counts need `LOG_REQUESTS=true`; the recovery and `auth.jwt_rejected` counts do not.

**Get told (optional, off by default):** `./scripts/alert-hook.sh` reads the last `ALERT_SINCE` (default 15m)
of logs and sends one short message when there is a recovery client anomaly, a refused recovery token, more than
`ALERT_5XX_MAX` (20) server errors or more than `ALERT_JWT_REJECTED_MAX` (100) rejected tokens. It sends nothing
unless you set, in `.env`:

```
ALERT_HOOK=email            # or ntfy; off (default) does nothing
ALERT_EMAIL_TO=you@example.org
# ALERT_HOOK=ntfy
# ALERT_NTFY_URL=https://ntfy.sh/a-hard-to-guess-topic     # a secret: the script never prints it
```

* `email` goes through the same sender as the sign-in codes (`mail-test.sh` shows the settings); the message
  is a plain summary. `ntfy` posts to the URL you give (ntfy.sh is free, or your own server).
* `./scripts/alert-hook.sh --dry-run` shows the decision and the text and sends nothing; `--test` sends a
  labelled test alert so you can check the channel.
* The message holds counts and names, never a log line.
* Nothing runs it by itself. To run it every 15 minutes, example units are in
  `deploy/selfhost/systemd/examples/` (`travelmap-alert.service.example`, `travelmap-alert.timer.example`).
  **No script installs them**: installing a timer on your server is your decision. If you do, copy them without
  the `.example` suffix to `/etc/systemd/system/`, fill in `@USER@` and `@SELFHOST_DIR@`, then
  `sudo systemctl daemon-reload && sudo systemctl enable --now travelmap-alert.timer`. Keep `ALERT_SINCE` equal
  to the timer interval so an event alerts once. Remove with `sudo systemctl disable --now travelmap-alert.timer`.

Not verified on the live server: the real `docker compose logs` output of the backend through
`logs-report.sh`, the e-mail and ntfy delivery, and the timer examples (tested only with stubs and fake
logs, `deploy/selfhost/tests/scripts.test.sh`).

### Uptime alert

The site runs on one server behind one Tailscale Funnel: when the machine, Docker or the Funnel is down,
nothing on the server can tell you. `./scripts/healthcheck-ping.sh` is the small, free fix. Every 5 minutes it
GETs the public `<API_PUBLIC_URL>/health/ready` and pings an **external** monitor; the monitor mails or pushes
you when the pings **stop** (server dead, no internet) or when a `/fail` ping arrives (server up, public URL
not answering 200). It is off unless `HEALTHCHECK_PING_URL` is set, installs nothing, and no URL or account is
in the repository.

1. Make a free check at healthchecks.io (or a "Push" monitor in a self-run Uptime Kuma). Period 5 minutes, grace
   10 minutes, and add your e-mail or phone push as the notification. Copy its ping URL (a secret).
2. In `deploy/selfhost/.env`: `HEALTHCHECK_PING_URL=https://hc-ping.com/<your-uuid>` (for Uptime Kuma push
   monitors also `HEALTHCHECK_FAIL_SUFFIX='?status=down'`).
3. Try it: `cd ~/travelmap/deploy/selfhost && ./scripts/healthcheck-ping.sh --dry-run`, then
   `./scripts/healthcheck-ping.sh`. The output shows only the monitor's host, never the URL.
4. Every 5 minutes: copy `systemd/examples/travelmap-healthcheck.{service,timer}.example` to
   `/etc/systemd/system/` without `.example`, fill in `@USER@` and `@SELFHOST_DIR@`, then
   `sudo systemctl daemon-reload && sudo systemctl enable --now travelmap-healthcheck.timer`. **No script
   installs them**; remove with `sudo systemctl disable --now travelmap-healthcheck.timer`.

Option B, no script at all: an HTTP monitor from outside (healthchecks.io has none; UptimeRobot's free plan or
a self-run Uptime Kuma on another machine) on `https://<PUBLIC_HOST>/api/health/ready`. It sees a Funnel problem
that is only visible from outside, which the script on the same server cannot. Using both is cheapest and best.
Exit codes: 0 site OK, 1 site check failed, 2 bad settings, 3 site OK but the ping was not delivered.
Not verified on the live server: real healthchecks.io delivery and the timer examples (tested with a stub
`curl` only, `deploy/selfhost/tests/scripts.test.sh`).

---

## Backups and restore

`backup.sh` writes `backups/<date-time>/` with `travelmap.dump`,
`keycloak.dump` (users and passkeys), `terraform.tar.gz` (Keycloak state),
`env` (**your secrets**), `deletion-ledger.log` (a copy of the deletion ledger, read after
the dumps) and `SHA256SUMS`. Each dump is checked with
`pg_restore -l` when it is written. Afterwards the newest `BACKUP_KEEP` (14)
backups are kept and older ones deleted; `backup.sh --no-rotate` never deletes.

**Encrypt them (`BACKUP_AGE_RECIPIENTS_FILE`, recommended, required for an off-site copy).**
With a file of age **public** keys set in `.env`, every file above is written as `<name>.age`
while it is produced: no plaintext dump, `.env` or state touches the disk, and the private key
never lives on the server. Full runbook, including key generation on your own machine, rotation and
rollback: `docs/security/backups-cifrados.md`. In short, on the server:

```bash
sudo apt install age
sudo install -d -m 755 /etc/travelmap
printf '# owner age public key (backups)\nage1...\n' | sudo tee /etc/travelmap/backup-recipients.txt
sudo chmod 644 /etc/travelmap/backup-recipients.txt
# in deploy/selfhost/.env, section 7:
BACKUP_AGE_RECIPIENTS_FILE=/etc/travelmap/backup-recipients.txt
./scripts/backup.sh --dry-run      # must say "encrypted with age"
```

| `BACKUP_AGE_RECIPIENTS_FILE` | Result |
|---|---|
| empty (the default in `.env.example`) | plaintext backups, local only; with `BACKUP_RCLONE_REMOTE` set the local backup is made, nothing is uploaded, nothing is rotated, and `backup.sh` exits non-zero |
| a readable file with at least one `age1...` line | encrypted backups; off-site copy allowed |
| missing, unreadable, no `age1...` line, or holding a private key (`AGE-SECRET-KEY-`) | **no backup at all**, non-zero exit (so check with `--dry-run` right after setting it) |

`status.sh` reports which of the three you have. The backup runs on the host (systemd timer),
not in a container, so there is nothing to mount; the timer's user must be able to read the file
(it holds public keys only, mode 644 is fine).

**Retention is a promise to the people who use the site.** The privacy page says a
deleted account stays in backups for up to 14 days. `BACKUP_KEEP=14` is a *count*, so
it is 14 days only while the timer runs once a day (`backup-timer.sh install` does).
Do not raise `BACKUP_KEEP`, or run `backup.sh` more often than daily, without changing
the sentence in `frontend/privacy.html` and `frontend/account-deleted.html`. The
off-site copy (below) is rotated too: `backup.sh` keeps the newest `BACKUP_OFFSITE_KEEP`
there (default `BACKUP_KEEP`) and deletes only folders named like a backup. If your bucket
cannot delete (Object Lock), set `BACKUP_OFFSITE_KEEP=0` and give the bucket a lifecycle rule
of 14 days or less, or the promise is false for that copy.

`./scripts/status.sh` prints a `[WARN]` with the exact fix when `BACKUP_RCLONE_REMOTE` is empty, when
backups are not encrypted (or `BACKUP_AGE_RECIPIENTS_FILE` is broken), or the newest
backup is older than 36 h (`BACKUP_MAX_AGE_H` changes the limit). Warnings never fail the status.

**Off-site copy** (recommended: a disk failure or theft takes local backups
too): set up `BACKUP_AGE_RECIPIENTS_FILE` first (above; an unencrypted backup is never
copied off-site), then `sudo apt install rclone`, `rclone config` (e.g. Google Drive; a
*crypt* remote on top is optional, the files are already encrypted), then set
`BACKUP_RCLONE_REMOTE=gdrive:travelmap-backups` in `.env`.
With the remote set, the order is: local backup, off-site copy, `rclone check`, **then**
rotation, local and off-site. If rclone is missing or the copy fails, `backup.sh` exits non-zero (the
timer shows as failed), keeps the new local backup and deletes nothing, so a
down remote never shrinks your copies (local backups grow until it works again;
check `systemctl status travelmap-backup.service`).

**Restore drill (monthly, safe):** `./scripts/restore.sh --drill` restores the
latest dumps into temporary databases `travelmap_drill` and `keycloak_drill`,
prints row counts next to the live ones (app tables; Keycloak `realm`,
`user_entity`, `credential`), fails if the restored Keycloak has no realm, and
deletes both databases. It proves the SQL restores, **not** that Keycloak boots on
that data or that logins and passkeys work: after a real restore, check a login.

**Real restore** (replaces live data). Order of events, so that a restore can
never destroy its own source:

1. the chosen backup is copied to `backups/.restore-src-*` (mode 700; the name
   does not match `20*`, so rotation ignores it; removed when the script ends);
2. a safety backup of the current data is taken with `--no-rotate`;
3. checksums of the copy and `pg_restore -l` of every dump are checked again;
4. only then backend and Keycloak are stopped and the databases replaced;
5. the **deletion ledger** is replayed (see "Deleting an account"): the app rows of every
   account deleted since the backup are deleted again before anything starts, and their
   Keycloak users once Keycloak is healthy, before the backend starts. If that fails the
   backend stays stopped.

If a step fails after a database was dropped, the services stay **stopped on
purpose** and the script prints the exact recovery command, e.g.
`./scripts/restore.sh <safety-backup> --only all --skip-safety-backup --yes`
(`--skip-safety-backup` exists for this: the current data is already broken).
`--dry-run` prints this plan.

```bash
./scripts/backup.sh --list
./scripts/restore.sh 20261007-033012        # or: latest
./scripts/restore.sh latest --only app      # app data only
./scripts/restore.sh latest --only keycloak # users/passkeys only
```

**Encrypted backups** (`--list` says `encrypted`) need the age private key at restore time. It
travels on `ssh`'s standard input and never touches the server's disk (from your machine):

```bash
ssh server 'cd ~/travelmap/deploy/selfhost && ./scripts/restore.sh --drill --identity -' < ~/keys/travelmap-backup.txt
ssh server 'cd ~/travelmap/deploy/selfhost && ./scripts/restore.sh latest --yes --identity -' < ~/keys/travelmap-backup.txt
```

(`--yes` because standard input carries the key and there is no terminal to type RESTORE; try
`--dry-run` first.) A wrong key stops the restore before anything is touched.

### Backups: what is and is not consistent

- **Two dumps are not one snapshot.** `travelmap.dump` and `keycloak.dump` are taken
  one after the other while the stack runs. Each is consistent on its own; together
  they can differ by the seconds between them (an e-mail change, a verification, a
  password reset or a new user in between can appear in one and not the other).
- **Restore order and partial restores.** Restore both together (`latest`, no
  `--only`) whenever you can. Restoring only one side after a loss on the other is
  legitimate but mixes points in time: after `--only keycloak` users may be missing
  that the app still references by Keycloak `sub`; after `--only app` the app may
  not know users that Keycloak has. Prefer Keycloak first, then the app, and check
  that a login and the trip list work.
- **The app keeps its own `email_verified_at`.** The app does not trust Keycloak for
  verification state: it stores its own timestamp and syncs attributes from the
  JWT. Restoring Keycloak alone does not roll that back, and restoring the app
  alone can un-verify users that Keycloak still considers verified.
- **RPO.** Data and identity are each as old as the last backup (daily timer: up
  to ~24 h, plus the seconds between the two dumps). Changes since the last backup
  are lost on restore; a backup can also resurrect state removed afterwards
  (retired passkeys, changed passwords): after a restore, review recent account
  changes and revoke sessions if needed. Deleted accounts are the exception: the
  deletion ledger deletes them again (`restore.sh`, `replay-ledger.sh`).

**New server from scratch:** clone the repo (step 1), copy a backup folder to
`deploy/selfhost/backups/`, `cp backups/<name>/env .env && chmod 600 .env`,
`./scripts/deploy.sh`, `./scripts/restore.sh <name> --yes`,
`./scripts/keycloak-apply.sh` (expects `No changes`), `./scripts/funnel.sh enable`.
For an **encrypted** backup: `sudo apt install age`, recover `.env` without leaving the key
on the server (`ssh server 'cd ~/travelmap/deploy/selfhost && umask 077 && age -d -i - -o .env backups/<name>/env.age' < ~/keys/travelmap-backup.txt`),
put the recipients file back where `BACKUP_AGE_RECIPIENTS_FILE` points, then
`./scripts/deploy.sh` and `./scripts/restore.sh <name> --yes --identity -` as above
(`docs/security/backups-cifrados.md`, step 6).

## Deleting an account and exporting data (ACC-01)

Design and failure table: `docs/design/ACCOUNT-DELETION.md`. Owner decisions built in: deletion is
immediate after an export offer; there is **no** admin endpoint (you delete other people in the Keycloak
console and the sweep erases their data); the export is JSON only and has no share link; backups keep a
deleted person for at most 14 days; the one thing kept after a deletion is the person's random Keycloak id
in the deletion ledger.

**What people do.** Profile page, "Your data": *Download my data* (`GET /api/users/me/export`, one JSON
file: profile and trips, no ids, no share link, no credentials) and *Delete my account*. Deleting asks them to
sign in again (`prompt=login`, `max_age=0`; the backend needs a token whose `auth_time` is at most 300 s old),
then to type their e-mail. `DELETE /api/users/me` then fences the account (every older token is refused),
ends the Keycloak sessions and disables the login, erases the trips, codes and product events in one
statement, appends the Keycloak id to the ledger, deletes the Keycloak user and marks the row finished. A
placeholder row (no personal field) stays for an hour so a stale token cannot re-create the account, then it
is purged. If Keycloak is down the request answers `202 deleting` and the backend finishes it by itself.

**Needs.** Nothing new to install: the service account is the existing `travelmap-recovery` (role
`manage-users`; no Terraform change), and the `ledger` Docker volume is created by compose. Without
`KEYCLOAK_RECOVERY_CLIENT_SECRET` or without the ledger, the backend answers 503 and changes nothing.

| Variable | Meaning |
|---|---|
| `DELETION_LEDGER_PATH` | Set by the compose file to `/ledger/deleted-subs.log` (the `ledger` volume). Do not move it into the backup folder. Production refuses to delete an account without it. |
| `ACCOUNT_SWEEP_INTERVAL_MIN` | Minutes between the passes that finish half-done deletions (default 15, 0 = off). |

**The ledger.** One line per deleted account: the Keycloak id and a UTC time, nothing else (a random UUID
that points to nobody once the user is gone). It lives in the Docker volume `<project>_ledger`, outside
`backups/`, and is never rotated; every backup also carries a copy (`deletion-ledger.log`, encrypted with
`BACKUP_AGE_RECIPIENTS_FILE`), so a server rebuilt from an off-site backup still knows who was deleted. `restore.sh` replays it (`replay-ledger.sh --app`, then `--keycloak`) so an
older backup does not bring a deleted person back. To read it: `docker cp travelmap-backend:/ledger/deleted-subs.log -
| tar -xO`. Lines older than `BACKUP_KEEP` days plus a margin are no longer needed; trimming is optional and
by hand.

**Accounts you delete in the Keycloak console.** Their trips stay in the database until
`./scripts/sweep-accounts.sh` (dry run: counts only) and then `./scripts/sweep-accounts.sh --apply`. It erases
only rows whose Keycloak user is gone, and erases **nothing** when Keycloak cannot list its users, when the
realm looks empty, or when more than `--max` (20) rows look orphaned: a Keycloak restored from an older backup
looks exactly like that, so read the dry run first. If the same person signs up again with a verified
address before you sweep, the backend heals it by itself (it asks Keycloak whether the old identity is gone,
erases the old row and creates the new account; an address whose old identity still exists stays a
409 with a message that says to contact you).

**Looking for stuck deletions.** `./scripts/sweep-accounts.sh` prints "N stuck": rows that failed 10 times
(the backend log has `account_deletion.step_failed`). Fix the cause (usually Keycloak or the ledger volume),
then `docker exec travelmap-postgres psql -U postgres -d travelmap -c "UPDATE users SET deletion_attempts = 0
WHERE deletion_state IS NOT NULL"` and run the sweep again.

**What deletion does not touch** (and the privacy page says so): backups (up to 14 days, see Backups),
server logs (no e-mail or token by construction; they rotate by size), Keycloak credential events if you
enabled them (they expire by `credential_events_retention_days`), and e-mails already sent, which stay with
your mail provider.

**Unverified against a real Keycloak 26.8.1:** that `manage-users` alone allows `DELETE /users/{id}`, that the
access token carries `auth_time`, and that `prompt=login&max_age=0` works with the passkey-first login page.
Test with a throwaway account before relying on it (owner steps in the ACC-01 line of `.planning/ROADMAP.md`).

---

## Subdomains mode (your own domain)

In `.env`: `HOST_MODE=subdomains`, `DOMAIN=example.com`, then either:

**Cloudflare Tunnel** (`INGRESS=cloudflared`, no open ports):
1. Cloudflare dashboard → *Zero Trust → Networks → Tunnels → Create a tunnel*
   (Cloudflared), name it `travelmap`, copy the token from the Docker command
   into `CLOUDFLARE_TUNNEL_TOKEN`.
2. In the tunnel, add two *Public hostnames*: `api.example.com` → `HTTP` →
   `proxy:80`, and `auth.example.com` → `HTTP` → `proxy:80`.
3. `./scripts/deploy.sh && ./scripts/keycloak-apply.sh`.

**Caddy with Let's Encrypt** (`INGRESS=caddy`, `ACME_EMAIL=you@example.com`):
create DNS A records `api` and `auth` pointing to your public IP (Cloudflare:
DNS only / grey cloud), forward TCP 80 and 443 on the router to the server,
allow them in ufw (`sudo ufw allow 80/tcp && sudo ufw allow 443`), deploy.
Caddy is then the only thing published on `0.0.0.0` (Docker-published ports
bypass ufw rules, which is why everything else stays on 127.0.0.1).

GitHub secrets for this mode: `VITE_API_URL=https://api.example.com/api`,
`VITE_KEYCLOAK_URL=https://auth.example.com/auth`. Keycloak keeps the `/auth`
path in both modes.

Client IPs (rate limiting): the scripts set `TRUSTED_PROXY_HOPS` per mode —
Funnel → proxy → backend = 2, Cloudflare edge → cloudflared → proxy → backend = 2
(the edge writes the client into X-Forwarded-For, the proxy appends cloudflared),
Caddy → backend = 1.

---

## Running the end-to-end suites against a stack

Two suites exist; neither is meant for production data. The coverage map is
[design/REAL-STACK-COVERAGE.md](design/REAL-STACK-COVERAGE.md).

**`deploy/selfhost/tests/stack-e2e.sh`** (shell, `curl`; sandbox or staging stack only, it creates a test
user and test data, and some phases stop containers). What it covers: the public surface
(`public`: health, issuer, blocked admin paths, `Secure` cookies), login (`login`: OIDC code + PKCE,
the token is accepted by the API, a forged one is refused), CORS (`cors`), the client address the
backend sees (`xff`), backup and restore (`backup`), an idempotent second deploy (`idempotent`),
Postgres down and up (`postgres`), a restart of every container (`restart`), and, opt-in with a mail
sink, OTP mail over STARTTLS (`mail`), invitations (`invite`), sign-up (`register`), the e-mail
verification gate (`verify`) and recovery (`recover`). It drives HTTP only: **no browser, no session
states** (a session ended by an admin, a disabled user, two tabs, an expired token during a write).

**Playwright real-stack specs** (`tests/e2e/real-stack-*.spec.ts`, `contract-*.spec.ts`): the built
frontend in a real Chromium against Keycloak, the backend and Postgres. They sign users up, create
and delete users and trips (with the Keycloak admin API), and some of them change realm settings
(token lifetime, SSO idle and maximum, "remember me") for the length of one test. So:

- **Never run them against production data.** They refuse to start when Keycloak, the API or the page
  is not on `localhost` unless `E2E_ALLOW_NON_LOCAL=1`; set that only for a staging or sandbox stack
  you can throw away (a second realm of the same Keycloak is not isolation enough: the worker client
  can reach every user of the realm it is created in).
- Specs that change realm settings (`withRealm`) additionally need `E2E_ALLOW_REALM_CHANGES=1` on a
  non-local Keycloak and the **master** admin password file (`KC_MASTER_ADMIN_PASSWORD_FILE`); without
  the flag they are skipped. Token lifetimes and SSO limits are global to the realm: while one runs, every
  real user of that realm is affected. They restore the values in a `finally`.
- No spec is read-only. The only read-only checks of a deployed server are the `public` and `login`
  phases of `stack-e2e.sh` and the headers/discovery checks of `idp-hardening.spec.ts` (HTTP only, no
  users created), which is also what you run against production if you want a smoke test.
- They need the worker client secret (`KC_ADMIN_CLIENT_ID` / `KC_ADMIN_CLIENT_SECRET`) and, for the
  sign-up and recovery flows, a mailbox they can read (Mailpit's API, or the local sink of
  `scripts/ci/mail-sink.mjs`). On a machine without Docker use `scripts/ci/local-real-stack.sh`, which
  starts the same stack as local processes.

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `deploy.sh`: *Port 28080 is already used* | Another program has it. Pick a free port in `.env` (`PROXY_PORT`), deploy, `./scripts/funnel.sh disable && ./scripts/funnel.sh enable`. |
| Backend restarts, log says `invalid configuration, refusing to start` | The log line lists every missing/invalid setting. Fix `.env`, `./scripts/deploy.sh --no-build`. |
| `/api/health/ready` = 503 `schema_not_migrated` | Migrations not applied: `./scripts/deploy.sh`. |
| `/api/health/ready` = 503 `db_unreachable` | Postgres down: `./scripts/compose.sh ps`, `./scripts/compose.sh logs --tail=50 postgres`. |
| Browser console: *blocked by CORS policy* | `FRONTEND_ORIGIN` must be exactly `https://manudubo.github.io` (no path, no trailing slash). Check: `curl -si -X OPTIONS https://<host>/api/trips -H 'Origin: https://manudubo.github.io' -H 'Access-Control-Request-Method: GET' \| grep -i access-control-allow-origin`. |
| Browser console: *Refused to connect ... Content Security Policy* | The Pages build has old URLs baked in. Fix the `VITE_*` secrets and re-run the Pages deploy (step 8). |
| Login page: *Invalid parameter: redirect_uri* | Realm not applied, or `FRONTEND_ORIGIN`/`FRONTEND_BASE_PATH` wrong: fix `.env`, `./scripts/keycloak-apply.sh`. |
| Keycloak error page (e.g. *Registration not allowed*): *Back to application* goes to `http://localhost:5173/...` | The realm was applied before the client root/base URL came from `FRONTEND_ORIGIN`. Re-run `./scripts/keycloak-apply.sh`: the plan shows the `japan-trip-frontend` client changing `root_url`/`base_url` to `https://manudubo.github.io/tplan/`. |
| Login page: *HTTPS required* | Keycloak reached without `X-Forwarded-Proto: https`. Only use the public URL; the proxy adds the header. |
| API answers 401 right after a good login | Issuer mismatch: `KEYCLOAK_URL` must equal the public `.../auth` URL (the scripts derive it from `PUBLIC_HOST`). Also check the server clock: `timedatectl` must say *System clock synchronized: yes* (tokens live 5 minutes). |
| Passkey: *operation not allowed* / not offered | The page host differs from the passkey rpId (`PUBLIC_HOST`). Renamed machine? See [Passkeys](#passkeys-and-the-host-name). |
| Signed out on every page load / cookies dropped | Use the HTTPS URL (Keycloak cookies are `Secure`). Safari with *Prevent cross-site tracking* blocks Keycloak's third-party check; login still works with redirects. |
| No verification email | `./scripts/mail-test.sh you@example.com` (backend side), `./scripts/status.sh` (E-mail section), `./scripts/compose.sh logs keycloak \| grep -i mail`. Gmail needs an *App password*, not your normal one. Resend without a verified domain only sends to your own address. |
| `funnel.sh`: *Port 443 ... already configured* | Something else uses Funnel 443. Check `tailscale funnel status`; free it yourself or ask for help. |
| `https://...ts.net` does not open from outside | `tailscale funnel status` must show *Funnel on* for 443; HTTPS certificates and the `funnel` attribute must be enabled (step 4). New names can take minutes to resolve. |
| `keycloak-apply.sh`: *exists in Keycloak but not in Terraform state* | `state/` was lost. Restore it from a backup (`terraform.tar.gz`), or ask for help importing (`terraform/keycloak/import.sh`). |

---

## Security checklist (internet-facing home server)

- [ ] `.env` is mode 600, not in git, and backups (which contain it) are private / encrypted off-site.
- [ ] Only 127.0.0.1 ports are published (`./scripts/status.sh` "Conflicts" section; `docker ps` shows `127.0.0.1:` for travelmap containers).
- [ ] `https://<host>/auth/admin/` and `https://<host>/auth/realms/master` answer 404 from outside.
- [ ] Keycloak admin password is the generated one (64 hex chars) and only used by the scripts; your own console account (`OWNER_ADMIN_*`) works there and `state/` is mode 700 ([Admin console](#admin-console)).
- [ ] No test users in the realm (production profile; Terraform refuses otherwise). Registration off, or on deliberately with the purge timer installed ([Open sign-up](#open-sign-up)).
- [ ] `KEYCLOAK_RECOVERY_CLIENT_SECRET` only in `.env`; no `japan-trip-worker` client in the realm.
- [ ] SSH: key login only (`PasswordAuthentication no`), consider `./scripts/bootstrap.sh --fail2ban`.
- [ ] Automatic security updates: `./scripts/bootstrap.sh --unattended-upgrades` (if not already handled).
- [ ] Daily backups + monthly `restore.sh --drill` + an off-site copy.
- [ ] Uptime monitor on `/api/health/ready`.
- [ ] `./scripts/smoke.sh` passes (admin and master realm blocked, 401 without token, CORS only for the Pages origin, no wildcard redirect URIs).
- [ ] `./scripts/update.sh` at least monthly (also updates base images on rebuild).

## Go-live checklist

- [ ] `./scripts/status.sh` → `All checks passed.`
- [ ] `./scripts/smoke.sh` → `Smoke test passed` (from a laptop too: `--public-only`); optionally create the smoke user so step 6 signs in for real ([Smoke test](#smoke-test-is-the-real-site-working-end-to-end)).
- [ ] From mobile data: `https://<host>/api/health/ready` → `{"status":"ready"}`.
- [ ] GitHub secrets set (4), Pages redeployed, sign-in redirects to `<host>/auth`.
- [ ] First account works: **Sign up** (passkey, then the emailed 6-digit code) or the `add-user.sh` invite email (the link sets your password; you sign in).
- [ ] With sign-up open: `tests/stack-e2e.sh register verify recover` on a staging copy passes (needs the test SMTP sink, see `tests/compose.test.yml`).
- [ ] With sign-up open, **on a real phone** (the one thing no test can do: a virtual authenticator is not Face ID / Touch ID / Android biometrics, and the rpId is your real `*.ts.net` name): on mobile data (not your Wi-Fi) open the app, **Sign up** with a spare address, create the passkey with the phone's own prompt, enter the mailed 6-digit code, see the dashboard. Then sign out and sign in with that passkey; the browser must offer it by name. Check `./scripts/purge-unverified.sh` does not list that account afterwards. Repeat once on a second platform (iPhone Safari or Android Chrome) if you have both.
- [ ] Sign-up throttle sees real addresses ([Sign-up throttle](#sign-up-throttle)): with `SIGNUP_THROTTLE_LIMIT=2` in `.env` for a minute, submit the empty sign-up form twice on mobile data, then once from Wi-Fi: a third try from the same network must say "Too many sign-up attempts", the Wi-Fi one must not (if it does, the real address is not reaching the proxy: set `SIGNUP_THROTTLE_LIMIT=0` and check `TRUSTED_PROXY_HOPS`). Put the limit back afterwards.
- [ ] Create a trip, reload, it is still there; sign out and in again.
- [ ] Optional: register a passkey and sign in with it.
- [ ] Backup timer installed (`./scripts/backup-timer.sh status`), drill passed.
- [ ] Uptime monitor alerting to your phone.
- [ ] Your existing services (Home Assistant on `:8443`, etc.) still work.

---

## Reference

**Settings derived by the scripts** (not in `.env`): `KC_PUBLIC_URL`
(`https://<host>/auth`), `API_PUBLIC_URL`, `ALLOWED_ORIGINS` (=`FRONTEND_ORIGIN`),
`PASSKEY_RP_ID`, `TRUSTED_PROXY_HOPS`, compose profiles. That is why the
scripts (or `./scripts/compose.sh`) must be used instead of plain
`docker compose`.

**Backend environment** (validated at start-up by `backend/src/node/bootstrap.ts`,
with the same rules the app uses at run time; the process exits listing every
problem; the list is `SERVER_ENV_CONTRACT` in `backend/src/node/config.ts`, and
a test checks that compose forwards it): `ENVIRONMENT`, `DATABASE_URL`,
`DB_DRIVER=pg`, `KEYCLOAK_URL`, `KEYCLOAK_REALM`, `VALID_AUDIENCES`,
`KEYCLOAK_JWKS_URL` (internal, set by compose), optional `KEYCLOAK_ISSUER` and
`ALLOWED_AZP`, `FULL_ACCESS_AZP` (optional, see docs/security/api-audience-and-scopes.md), `OTP_SECRET` (≥32 chars), `EMAIL_PROVIDER`, `MAIL_FROM` + `MAIL_FROM_NAME`
(aliases `EMAIL_FROM`, `SMTP_FROM`; must agree) + `RESEND_API_KEY` or `SMTP_HOST`/`SMTP_PORT`/`SMTP_SECURE`
(`starttls`/`tls`)/`SMTP_USER`/`SMTP_PASS`, `ALLOWED_ORIGINS` (exact https
origins), `NOMINATIM_CONTACT`, optional `NOMINATIM_USER_AGENT` and
`NOMINATIM_URL`, `TRUSTED_PROXY_HOPS`, `CLIENT_IP_HEADER`, `LOG_LEVEL`
(`info`; `warn` hides the per-request lines), optional `PG_POOL_MAX` (10),
`PG_IDLE_TIMEOUT_MS`, `PG_CONNECT_TIMEOUT_MS`, `PG_STATEMENT_TIMEOUT_MS` (15000),
`PG_LOCK_TIMEOUT_MS` (5000), `PG_IDLE_IN_TRANSACTION_TIMEOUT_MS` (15000; 0 turns
any of the three off), `SHUTDOWN_TIMEOUT_MS`,
`LOG_REQUESTS`. Every other variable is passed to the app unchanged.

**What could not be tested before go-live** (see
`.planning/qa/SELFHOST-REPORT.md`): real Tailscale Funnel, Cloudflare Tunnel,
Let's Encrypt and real email delivery were simulated locally (TLS front with a
private CA, Mailpit). Steps 7–9 above are the real-world check.

## Runtime upgrades: Node 24, Postgres 18 and PostGIS (roadmap 01 and 07)

Nothing changes until you set a variable in `.env`; unset, the stack runs Node 22 and `postgres:16-alpine`
as before.

- **Node.** `NODE_IMAGE` (commented in `.env.example`) builds the backend, `migrate` and the proxy on another Node
  image. Set it to the Node 24 line once the workflow **Upgrade compatibility** is green on `main`, then
  `./scripts/deploy.sh`; delete the line and deploy again to go back.
- **Postgres 18 with PostGIS.** `POSTGRES_IMAGE` and `POSTGRES_VOLUME=pgdata18` move both databases (app and
  Keycloak) to a new volume, restored from a backup; the old `pgdata` volume stays as the rollback. Never set
  them without following the runbook `docs/security/upgrade-postgres-18-postgis.md`: on the new volume alone the
  stack starts with empty databases.
- **Places near the hotel.** `PLACES_NEARBY_ENABLED=true` turns on `GET /api/nearby/trips/:tripId/destinations/:destId`
  (off: 404). It uses PostGIS when the extension is installed and a haversine query otherwise, with the same results.
