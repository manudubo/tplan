# Backend database role without DDL (DB-14, OPS-17)

Audit 2026-12-12. Status: **prepared, not applied**. Nothing here has been run against the server.

## Why

The backend connects as `travelmap`, which owns the database, the `public` schema and every table. An SQL injection or a code-execution bug in the backend could then `DROP` or `ALTER` tables, disable the integrity triggers or create functions. An owner also skips row-level security unless the table forces it, so any future RLS policy would start switched off for the app.

Migrations already run in a separate `migrate` service, so the backend never needs DDL.

## What changes

| Role | Used by | Can |
|---|---|---|
| `travelmap` (unchanged) | the `migrate` service (drizzle-kit) and admin `psql` | everything, as owner |
| `travelmap_app` (new) | the backend container | read and write rows, use sequences, call functions, read `drizzle.__drizzle_migrations`; no CREATE, ALTER, DROP or TRUNCATE; owns nothing |

The script is `deploy/selfhost/postgres/roles/split-app-role.sql`. It is idempotent, and the default privileges it sets cover tables created by later migrations, as long as they run as `travelmap`. `backend/src/db/app-role.test.ts` runs it on a scratch database migrated to the latest migration and checks all of the above, including that DDL fails with `42501`.

It also sets the DB-06 session limits on the role (`statement_timeout` 15 s, `lock_timeout` 5 s, `idle_in_transaction_session_timeout` 15 s), so they hold even outside the Node pool.

## Steps for the owner

Run on the server, in `deploy/selfhost`. Take a backup first.

1. Generate a password for the new role and add it to `.env` (it is a secret; never commit it):
   ```sh
   echo "APP_RUNTIME_DB_PASSWORD=$(openssl rand -hex 24)" >> .env
   ```
2. Create the role and its grants (as the owner, inside the Postgres container):
   ```sh
   set -a; . ./.env; set +a
   docker compose -f docker-compose.prod.yml exec -T \
     -e PGPASSWORD="$APP_DB_PASSWORD" postgres \
     psql -v ON_ERROR_STOP=1 -U travelmap -d travelmap \
       -v owner_role=travelmap -v app_role=travelmap_app -v app_pw="$APP_RUNTIME_DB_PASSWORD" \
       -f - < postgres/roles/split-app-role.sql
   ```
3. Point only the backend at the new role, with one line in `.env` (no change to `docker-compose.prod.yml`: its
   `backend` service reads `BACKEND_DATABASE_URL` and falls back to the owner role when it is unset):
   ```sh
   cd ~/travelmap/deploy/selfhost && cp -p .env .env.bak-app-role && \
     echo 'BACKEND_DATABASE_URL=postgresql://travelmap_app:${APP_RUNTIME_DB_PASSWORD}@postgres:5432/travelmap' >> .env
   ```
   The single quotes keep `${APP_RUNTIME_DB_PASSWORD}` literal: Compose fills it in from `.env`. The `migrate` service
   keeps `travelmap`.
4. Restart the backend and check it:
   ```sh
   ./scripts/compose.sh up -d backend
   ./scripts/smoke.sh
   docker compose -f docker-compose.prod.yml exec -T postgres \
     psql -U travelmap -d travelmap -c "SELECT usename, count(*) FROM pg_stat_activity WHERE datname='travelmap' GROUP BY 1"
   ```
   The backend's connections should show as `travelmap_app`.
5. After every later migration nothing else is needed. If a migration is ever run as another role, or after `scripts/restore.sh` (a dump taken with `--no-acl` or before step 2 carries no grants for the new role), run step 2 again.

## Rollback

Delete the `BACKEND_DATABASE_URL` line from `.env` and restart the backend (`./scripts/compose.sh up -d backend`). The new role can stay; to remove it:
```sql
REASSIGN OWNED BY travelmap_app TO travelmap; DROP OWNED BY travelmap_app; DROP ROLE travelmap_app;
```

## Next: row-level security

With the backend on `travelmap_app`, [rls-runbook.md](rls-runbook.md) turns on the policies of migration 0041, table by table (`scripts/rls.sh`), with a second role, `travelmap_jobs`, for the background jobs.

## For a new install

`postgres/init/10-create-databases.sh` runs only when the volume is created. A later change can call the same script from there so new installs start with both roles; it is left as is for now so the existing server and a fresh install do not drift apart before step 3 is applied.
