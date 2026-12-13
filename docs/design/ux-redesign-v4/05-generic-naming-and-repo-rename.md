# 05 - Generic naming and repo rename

Why: the product is a generic trip planner (TPlan). Japan 2026 is one demo trip. Names that say Japan
(package names, repo name, realm, theme directories) mislead new contributors. This note records what
was renamed, what is left, how risky each leftover is, how to migrate it, and a runbook to rename the
GitHub repository. Nothing here was done on GitHub.

Hard rule behind the split: anything that breaks sessions, stored data or deploys is documented here,
not changed in the same commit as cosmetic renames.

## 1. Done in this change (safe)

| What | Before | After |
|---|---|---|
| Root package (`package.json`, `package-lock.json`) | `prueba-map-japan` | `tplan` |
| Frontend workspace | `japan-itinerary-2026` | `tplan-frontend` |
| Backend workspace | `prueba-map-japan-backend` | `tplan-backend` |
| E2E package (`tests/package*.json`) | `prueba-map-japan-tests` | `tplan-tests` |
| Outbound User-Agent product token (`backend/src/routes/{geocode,suggestions,city-feed}.ts`, `backend/src/types/index.ts`, geocode test) | `TravelMap-PruebaMapJapan/1.0` | `TPlan/1.0` (the contact URL in `suggestions.ts` still points at the repo; update it at step 6 of the runbook) |
| Page to service-worker message (`frontend/src/modules/offlineTrip/files.ts`, `frontend/public/sw.js`) | `japan-trip:save-trip-files` | `tplan:save-trip-files`; the SW still accepts the old name (a page cached before the update may send it); test added in `frontend/tests/offline-trip-files.test.ts` |
| `CLAUDE.md`, `README.md`, `DEVELOPMENT.md` title and tree | Japan Itinerary 2026 / `PruebaMapJapan/` | TPlan / `tplan/` |

npm commands use workspace directories (`--workspace=frontend`), not package names, so no script or CI
step changed. Nothing in the repo imports the packages by name.

## 2. Remaining Japan-named identifiers

Risk: L = cosmetic, M = breaks tooling or caches if done carelessly, H = breaks sessions, data or deploys.

| # | Identifier | Where | Risk | Decision |
|---|---|---|---|---|
| 1 | GitHub repo `manudubo/PruebaMapJapan` | git remote, `deploy/selfhost/runner/install.sh` (`RUNNER_REPO_URL`), `docs/SELF-HOSTING.md`, `SETUP.md`, `backend/src/routes/suggestions.ts` User-Agent URL, `deploy/selfhost/tests/runner.test.sh` | H | Runbook in section 3 |
| 2 | URL base `/PruebaMapJapan/` | `frontend/build/basePath.ts` `DEFAULT_BASE`, `config/deploy-defaults.json` `appBasePath`, `deploy/selfhost/.env.example` `FRONTEND_BASE_PATH`, CI (`security.yml`, `qa-continuous-audit.yml`), `scripts/**`, `uat-passkeys.spec.ts`, many tests | H | Changes only with the repo rename (the Pages path is the repo name). Runbook step 1 and 5. CLAUDE.md says it must stay while the Pages fallback exists |
| 3 | `manudubo.github.io/PruebaMapJapan/` | `config/deploy-defaults.json`, `deploy/selfhost/.env.example`, `docs/SELF-HOSTING.md`, `scripts/qa/e2e-audit.mjs`, `scripts/email-preview.mjs`, `deploy/selfhost/tests/oidc-login.mjs` | H | Same as 2. GitHub does NOT redirect a renamed repo's Pages site |
| 4 | Keycloak realm `japan-trip` | `frontend/src/auth/keycloak.ts`, `frontend/src/pages/profile.ts`, `deploy/selfhost/{scripts,docker-compose*.yml,.env.example,frontend/Dockerfile}`, CI workflows, `terraform/keycloak`, `keycloak/themes/japan-trip*`, backend tests | H | Not renamed. The realm name is in every issued token (`iss`), in the login URLs and in the backend `KEYCLOAK_ISSUER`; accounts and sessions live in it. Plan A |
| 5 | Client ids `japan-trip-frontend`, `japan-trip-worker` | same files as 4, backend `VALID_AUDIENCES` / `ALLOWED_AZP`, `deploy/selfhost/scripts/{smoke,add-user}.sh` | H | Not renamed. Plan B |
| 6 | Terraform addresses `keycloak_realm.japan_trip`, `keycloak_openid_client.japan_trip_frontend`, `...japan_trip_worker`, `keycloak_realm_user_profile.japan_trip` | `terraform/keycloak/*.tf`, `deploy/selfhost/scripts/keycloak-apply.sh`, `scripts/ci/keycloak-flow.sh`, `deploy/selfhost/tests/scripts.test.sh`, `docs/SELF-HOSTING.md` | M | A renamed resource address makes Terraform destroy and recreate the realm unless a `moved` block is added. Plan C |
| 7 | Theme directories `keycloak/themes/japan-trip`, `-v2`, `-v3`, `-v4` | `keycloak/themes/`, `config/design-tokens.json`, `.github/workflows/ci.yml`, smoke scripts | H | Policy: `docs/practices/keycloak-theme-flow-versioning.md` (clone as `-vN`). Plan D |
| 8 | Local dev database `japan_trip` in docs (production DB is `travelmap`) | `SETUP.md`, `DEVELOPMENT.md`, `scripts/dev.js` | M | Documentation and local only; renaming breaks existing local volumes. Change docs and `scripts/dev.js` together when someone resets their local DB |
| 9 | Compose project `travelmap`, volumes `travelmap_*`, containers | `deploy/selfhost/**` | H | Not Japan-named; left alone (renaming means a volume copy) |
| 10 | Worker name `prueba-map-japan-api` | `backend/wrangler.toml`, `terraform/cloudflare/main.tf` (`script_name`), `DEVELOPMENT.md`, `SETUP.md` | H | Legacy Cloudflare path. Renaming creates a new Worker, a new `*.workers.dev` URL and loses its secrets. Plan E |
| 11 | Service worker cache prefix `japan-trip-<hash>` | `frontend/public/sw.js` (`CACHE_NAME`, `CACHE_PREFIX`, `LEGACY_CACHE_PREFIX`), `frontend/tests/{supply-chain-a11y,sw-lifecycle,sw-precache}.test.ts`, `tests/e2e/qa-sw.spec.ts` | M | Done (Plan F): new caches are `tplan-<hash>`; activate also retires `japan-trip-*` caches. Remove `LEGACY_CACHE_PREFIX` after two releases |
| 12 | CSS class and token prefix `jp-` (about 2150 uses, 151 files, includes `keycloak/themes`) | `frontend/src/**`, `frontend/*.html`, `keycloak/themes/**`, `config/design-tokens.json`, `docs/practices/controls.md` (`--jp-control-h`), layout lint and picture baselines | M | Not done: a wide mechanical change that conflicts with every in-flight UI branch, touches the IdP themes and invalidates baselines. Plan G |
| 13 | Demo fixtures and helpers named `japan*` (`japanTrip()` in test fixtures and `scripts/perf/*`, `frontend/src/data/itinerary.ts`, city pages) | tests, scripts | L | Demo content stays Japan on purpose; helper names can follow later |
| 14 | `localStorage` / `sessionStorage` / IndexedDB keys | `frontend/src/**` | none | Checked on this branch: no storage call mentions `japan`, `prueba` or `jp-`. Re-run the check in section 5 before each release; any future rename needs a read-old-write-new migration plus a test |
| 15 | Historical docs and planning files (`ANALISIS-REPO.md`, `codex-review.md`, `.planning/**`, `docs/audits`) | repo | L | Records of the past; left as written |

### Migration plans

- **Plan A, realm `japan-trip` to `tplan`.** Keycloak cannot rename a realm in place. Create realm `tplan`
  next to the old one (new Terraform resource, new theme repoint), move users with their credentials
  (a partial export does not carry password hashes; use `kc.sh export`/`import` or a database-level copy),
  and run both side by side: the backend must accept both issuers (`KEYCLOAK_ISSUER`, `VALID_AUDIENCES`,
  `ALLOWED_AZP`; today these are single-realm, so first add multi-issuer support with tests), the frontend
  reads `VITE_KEYCLOAK_REALM`. Switch the frontend build to `tplan`, force one re-login, watch for a week,
  then retire the old realm. Passkeys are bound to the RP id (`webauthn_rp_id` = Keycloak host), so they
  survive if the host stays the same. Gate: `deploy/selfhost/scripts/smoke.sh` green for both realms.
  Rollback: rebuild the frontend with the old `VITE_KEYCLOAK_REALM`. Needs an owner decision and a
  maintenance window; the realm name is only visible in the login URL, so the value is low.
- **Plan B, client ids.** Add the new client (`tplan-frontend`) in Terraform beside the old one, accept
  both in `ALLOWED_AZP` and `VALID_AUDIENCES`, ship the frontend with the new id, remove the old client
  after one SSO session lifetime (`terraform/keycloak/session-limits.tf`). The `-worker` client (service
  account) is rotated by changing `KC_ADMIN_CLIENT_ID` and its secret together.
- **Plan C, Terraform addresses.** Add `moved { from = keycloak_realm.japan_trip  to = keycloak_realm.tplan }`
  (and one per renamed resource) in the same commit that renames the address, run
  `./scripts/keycloak-apply.sh --dry-run` on the server and require "0 to add, 0 to destroy". Update the
  expected addresses in `deploy/selfhost/tests/scripts.test.sh` and `scripts/ci/keycloak-flow.sh`. The state
  is a local file on the server (`state/terraform/keycloak`, no remote backend); `moved` blocks need no
  state surgery. Back up `state/` first.
- **Plan D, theme directory.** Do not rename. At the next non-trivial theme change, clone as `tplan-v5`
  (policy), repoint the realm `login_theme` / `account_theme` / `email_theme`, delete the old directory
  after the deprecation window the practice defines.
- **Plan E, Worker.** Only if the Cloudflare path is still used: deploy a new Worker `tplan-api`
  (`wrangler.toml` `name`), copy secrets (`wrangler secret put`), change `script_name` in
  `terraform/cloudflare/main.tf`, update `VITE_API_URL` and `ALLOWED_ORIGINS`, then delete the old Worker.
  Production runs on the self-hosted backend, so the simplest answer is to leave it.
- **Plan F, SW cache prefix.** In `sw.js` set `CACHE_PREFIX = 'tplan-'` and `CACHE_NAME = 'tplan-__BUILD_VERSION__'`,
  and make `activate` delete every key that starts with `tplan-` (except the current) OR with the legacy
  `japan-trip-`. Update the three tests and the QA regex. Keep the legacy deletion for at least two
  releases.
- **Plan G, `jp-` prefix.** One mechanical commit on a quiet `main`: `git grep -l '\bjp-' | xargs sed -i 's/\bjp-/tp-/g'`
  (check `--jp-` custom properties and `data-jp-*` attributes separately), regenerate
  `config/design-tokens.json` with `node scripts/gen-idp-tokens.mjs --write`, run typecheck, unit tests,
  `ui-square-corners`, layout lint, the Keycloak theme specs for every theme version, and let the
  visual-baselines workflow rebuild pictures. Old theme versions (`-v2`, `-v3`) keep `jp-` until they are
  deleted (they are frozen by the versioning policy). Merge only when no UI branch is open.

## 3. Runbook: rename the GitHub repo to `tplan`

Impact summary: the self-hosted site (`FRONTEND_MODE=selfhost`, base `/`) does not depend on the repo
name and stays up the whole time. The GitHub Pages fallback is down between step 3 and step 5.

What GitHub does by itself: web and git URLs of `manudubo/PruebaMapJapan` redirect to `manudubo/tplan`
(`git fetch` and `git push` over the old remote keep working; issues, PRs, stars and watchers move with
the repo). What it does NOT do: the Pages URL `https://manudubo.github.io/PruebaMapJapan/` stops working
(no redirect) and becomes `https://manudubo.github.io/tplan/`; self-hosted runners stay registered to the
old URL until reconfigured. The redirect ends if anyone creates a new repo named `PruebaMapJapan` under
the same owner: never do that.

1. **Prepare the commit (before renaming, do not merge yet).** On a branch `chore/rename-tplan`:
   - `frontend/build/basePath.ts`: `DEFAULT_BASE = '/tplan/'` (still accepts `/` and any valid path).
   - `config/deploy-defaults.json`: `"appBasePath": "/tplan/"`; `backend/src/config/deploy-defaults.test.ts` pins the same value.
   - `deploy/selfhost/.env.example`: `FRONTEND_BASE_PATH=/tplan`.
   - Replace `/PruebaMapJapan/` in `.github/workflows/{security,qa-continuous-audit}.yml`, `scripts/**`,
     `uat-passkeys.spec.ts`, the tests that pin it (list with `git grep -l PruebaMapJapan`), docs, and
     CLAUDE.md ("Base URL default must stay `/tplan/` ...").
   - `deploy/selfhost/runner/install.sh` default `RUNNER_REPO_URL` and `deploy/selfhost/tests/runner.test.sh`.
   - `backend/src/routes/suggestions.ts` User-Agent contact URL.
2. **Register the new Pages path in Keycloak first (additive).** On the server, in `deploy/selfhost/.env`
   keep `FRONTEND_ORIGIN=https://manudubo.github.io` and `FRONTEND_BASE_PATH=/PruebaMapJapan`, and add
   the new site as an extra frontend: `FRONTEND_ORIGIN_EXTRA=https://manudubo.github.io/tplan/` (the
   variable accepts a path, see `.env.example`). Run `./deploy/selfhost/scripts/keycloak-apply.sh --dry-run`:
   expect one in-place update of `keycloak_openid_client.japan_trip_frontend` (redirect URIs, post-logout
   URIs, web origins) and no destroy; then run it for real. This is the only Keycloak change; realm,
   client id and themes are untouched. Backend `ALLOWED_ORIGINS` (CORS) is origin-only
   (`https://manudubo.github.io`) and unchanged.
3. **Rename on GitHub.** Settings, General, Repository name: `tplan` (or
   `gh repo rename tplan --repo manudubo/PruebaMapJapan`).
4. **Update remotes everywhere.**
   - Local clones and worktrees: `git remote set-url origin https://github.com/manudubo/tplan.git`.
   - **Server checkout `~/travelmap`:** `cd ~/travelmap && git remote set-url origin https://github.com/manudubo/tplan.git && git fetch origin && git status`.
     The directory name does not matter (keep `~/travelmap`; the Compose project `travelmap` and its
     volumes do not depend on the repo name). `deploy/selfhost/scripts/update.sh` runs `git pull` on the
     current branch, so it keeps working after `set-url`; check with `./deploy/selfhost/scripts/update.sh --dry-run`.
   - Self-hosted Actions runners (`docs/SELF-HOSTED-RUNNER.md`): the runner is bound to the repo URL. Remove it
     (`./config.sh remove --token <remove-token>`) and re-run `deploy/selfhost/runner/install.sh` with
     `RUNNER_REPO_URL=https://github.com/manudubo/tplan` (dry-run first). Until then jobs may queue.
5. **Merge the step 1 branch.** CI variables (`RUNNER`, `RUNNER_LIGHT`) and all repository secrets and
   variables move with the repo; check Settings, Secrets and variables, Actions, and that the `github-pages`
   environment still allows `main`. Pages builds with `DEFAULT_BASE=/tplan/`. Verify
   `https://manudubo.github.io/tplan/` loads, sign-in works, and the service worker scope is `/tplan/`.
   The old SW scope `/PruebaMapJapan/` stays orphaned in users' browsers; it is harmless (the URL is dead).
6. **Tidy the server config.** In `deploy/selfhost/.env` set `FRONTEND_BASE_PATH=/tplan` and empty
   `FRONTEND_ORIGIN_EXTRA` (or keep the entries you still need); run
   `./deploy/selfhost/scripts/keycloak-apply.sh` (the old `/PruebaMapJapan/` URIs go away: one in-place
   update) and `./deploy/selfhost/scripts/smoke.sh`.
7. **Terraform state.** Nothing to migrate for the repo rename: the Keycloak state is a local file on the
   server (`state/terraform/keycloak`, no remote backend) and no resource name contains the repo name.
   The Cloudflare module names the Worker, not the repo. Still take `cp -a state state.bak-$(date +%F)`
   before steps 2 and 6.
8. **Other places to check:** custom domain for Pages (none today), webhooks or OAuth apps that store the
   repo URL, badges and bookmarks, any `uses: manudubo/PruebaMapJapan/...` (none today:
   `git grep 'manudubo/' -- .github`), Dependabot (path based, unaffected).

Verification: `./deploy/selfhost/scripts/smoke.sh` (checks every registered frontend login page against
Keycloak), `npm run typecheck && npm run test:run` in `frontend`, backend tests, a manual sign-in on
the server site and on the Pages site.

Rollback:
- Before step 5: rename the repo back (Settings, or `gh repo rename PruebaMapJapan`); redirects reverse,
  Pages returns at the old path on the next push; `git remote set-url` back. Step 2 is additive, nothing
  to undo.
- After step 5: revert the merge commit on `main`, rename the repo back, `git remote set-url` back
  (server and local), restore `.env` and re-run `keycloak-apply.sh` (the realm client keeps both Pages
  paths while `FRONTEND_ORIGIN_EXTRA` is kept). If the server misbehaves:
  `git checkout <previous commit> && ./deploy/selfhost/scripts/deploy.sh` (the rollback rule of
  `update.sh`), and restore `state.bak-*` for Terraform.
- Never create a new repo named `PruebaMapJapan` while the rename is live.

## 4. Package names

Target: root `tplan`, workspaces `tplan-frontend` and `tplan-backend`, e2e `tplan-tests`. Done (section 1).

## 5. Re-checking the inventory

```bash
git grep -nIiE 'prueba-?map-?japan|japan-itinerary|japan[-_]trip' -- . ':!docs/audits' ':!.planning' ':!ANALISIS-REPO.md' ':!codex-review.md'
git grep -nIE "(localStorage|sessionStorage|indexedDB)" -- frontend/src | grep -iE "japan|prueba|jp-"
```

Every hit of the first command must be covered by section 2 (or by the legacy-name acceptance in `sw.js`).
