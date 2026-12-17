# Row-level security: turning it on, table by table (roadmap ficha 06)

Status: **prepared, not applied**. Nothing here has been run against the server. Every command runs on the server,
in `deploy/selfhost`, by the owner.

## What ships, and in what state

| Piece | Where | State after deploying the branch |
|---|---|---|
| Policies on 23 tables, helper functions in schema `app_rls` | migration `0041_rls_policies.sql` | created, **inert**: RLS stays disabled on every table |
| Request identity (`app.user_id`, `app.auth_sub`, `app.share_slug`, `app.feed_token`) | `backend/src/db/rls.ts`, `middleware/db.ts` | sent only with `DB_RLS_CONTEXT=true` (default `false`) |
| System handle for jobs | `DATABASE_URL_JOBS` | used only with `DB_RLS_CONTEXT=true` |
| Backend role without DDL | `postgres/roles/split-app-role.sql` | prepared ([db-app-role.md](db-app-role.md)) |
| Jobs role with BYPASSRLS | `postgres/roles/jobs-role.sql` | prepared |
| Switch per table | `scripts/rls.sh` | dry run by default |

Deploying 0041 changes nothing for users: the policies do not apply while RLS is disabled, and the backend keeps its
current handle while the switch is off.

### Why disabled, and why never FORCE
- `ENABLE` on a table while the backend still connects as `travelmap` (the owner) would do nothing, and `FORCE` would
  apply the policies to the migrate service and to the policies' own helper functions, which must see every row.
  So 0041 creates the policies and leaves the switch to this runbook, after the backend runs as a role that is neither
  owner, superuser nor BYPASSRLS.
- The helper functions (`app_rls.*_trip_ids()`) are `SECURITY DEFINER`, owned by `travelmap`: without FORCE they read
  past the policies, which avoids recursion between `trips` and `trip_collaborators`.

### Who bypasses the policies
| Role | Used by | RLS |
|---|---|---|
| `travelmap` (owner) | migrate service, admin `psql`, the helper functions | bypassed (owner, no FORCE) |
| `postgres` (superuser) | `purge-*.sh`, `backup.sh`, `restore.sh`, `rls.sh` | bypassed |
| `travelmap_jobs` (BYPASSRLS) | `DATABASE_URL_JOBS`: account sweeper (timer and `sweep-accounts.sh`), idempotency sweep, stale OTP purge, account recovery, account deletion, orphan healing, collaboration notices | bypassed |
| `travelmap_app` | every request | **applied** once a table is enabled |

A request with no identity setting reads zero rows of a protected table (fails closed). A write the policy refuses
answers the uniform 404.

## Before you start
- The backend runs a release with migration 0041 and `DB_DRIVER=pg` (the self-hosted default; the Neon HTTP driver
  cannot carry the request identity and the backend refuses to start with the switch on).
- Take a backup:
  ```sh
  ./scripts/backup.sh
  ```

## 1. The backend role without DDL
Follow [db-app-role.md](db-app-role.md), steps 1 to 4. At the end the backend connects as `travelmap_app` and
`./scripts/smoke.sh` passes. Nothing about RLS has changed yet.

## 2. The jobs role
```sh
echo "APP_JOBS_DB_PASSWORD=$(openssl rand -hex 24)" >> .env
set -a; . ./.env; set +a
docker compose -f docker-compose.prod.yml exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U postgres -d travelmap \
    -v owner_role=travelmap -v jobs_role=travelmap_jobs -v jobs_pw="$APP_JOBS_DB_PASSWORD" \
    -f - < postgres/roles/jobs-role.sql
```
It runs as `postgres` because only a superuser can grant BYPASSRLS. Run it again after `scripts/restore.sh`.

## 3. Turn the request identity on
Add to `.env` (the block is already in `.env.example`, commented):
```sh
DB_RLS_CONTEXT=true
DATABASE_URL_JOBS=postgresql://travelmap_jobs:${APP_JOBS_DB_PASSWORD}@postgres:5432/travelmap
```
Then:
```sh
./scripts/compose.sh up -d backend
./scripts/smoke.sh
./scripts/rls.sh status
```
Still no table has RLS on: the backend now sends the identity and the jobs use their own role, with the same results
as before. `rls.sh status` lists the 23 tables as `off` and the role checks as `ok`. If the backend does not start,
its log names the missing setting (`configuration_error`).

## 4. Enable RLS, one table at a time
Always the dry run first, then `--apply`, then the smoke test and a look at the logs:
```sh
./scripts/rls.sh enable idempotency_keys
./scripts/rls.sh enable idempotency_keys --apply
./scripts/smoke.sh
./scripts/logs-report.sh
```
`logs-report.sh` should show no new `http.rls_denied` warnings and no rise in 404s. Suggested order, one table per
step, a day apart for the trip tables:
1. `idempotency_keys`, `credential_leases`, `email_otp_codes`, `agent_runs`, `agent_proposals` (one owner, no sharing);
2. `invitation_blocks`, `trip_transfers`, `pending_email_invitations`, `trip_calendar_feeds`;
3. `trip_collaborators`, then `trips`;
4. `destinations`, `transits`, `hotels`, `days`, `activities`, `activity_authors`, `bank_places`, `trip_covers`,
   `trip_budgets`, `trip_expenses`, `trip_fx_rates`;
5. `users` last.

`./scripts/rls.sh enable all --apply` does every table at once; use it only after the table by table pass has been
clean. The script refuses to enable anything if the backend role is a superuser, has BYPASSRLS or owns a table, or if
`DB_RLS_CONTEXT` is not `true`.

## Rollback
Any step can be undone without a migration; the policies stay, inert:
```sh
./scripts/rls.sh disable all --apply      # or one table: ./scripts/rls.sh disable trips --apply
```
Then, if needed, `DB_RLS_CONTEXT=false` in `.env` and `./scripts/compose.sh up -d backend`; and, last, the old
`DATABASE_URL` as in the rollback of [db-app-role.md](db-app-role.md). Dropping the policies themselves needs a new
migration and is never part of a rollback.

## Tests and measurement
- `backend/src/db/rls-policies.test.ts`: per table, owner, editor, viewer, pending invitee, transfer recipient,
  stranger, public share, calendar feed, and no setting at all (zero rows).
- `TEST_DB_RLS=1 npx vitest run` (in `backend`) runs the whole suite as a non-owner role with RLS on every protected
  table. CI job `test-backend-rls` in `ci.yml`, not required.
- `RLS_BENCH=1 BACKEND_TEST_WORKERS=1 npx vitest run src/db/rls-bench.test.ts` measures the heavy routes with RLS
  off, with the request identity only, and fully on. The numbers are in the ficha.
