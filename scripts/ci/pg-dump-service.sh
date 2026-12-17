#!/usr/bin/env bash
# pg_dump of the CI Postgres service itself, run inside its container (docker exec), so the client is always the
# server's exact version. backend/tests/system/upgrade-path.test.ts compares two pg_dump --schema-only outputs; a
# runner client one minor behind the server printed per-column options the server had added (16.16 pg_attver) and
# the comparison failed, which is why CI used to pin the server to the runner's client. With this wrapper the CI
# server can follow the production pin (docker-compose.prod.yml) and a new major needs no client on the runner.
#
# usage: PG_SERVICE_CONTAINER=<container id> pg-dump-service.sh <pg_dump arguments...>
#   In a workflow: PG_SERVICE_CONTAINER: ${{ job.services.postgres.id }} and PG_DUMP pointing at this file.
#   The connection string is used as is inside the container: localhost:5432 there is the same server.
set -euo pipefail

container="${PG_SERVICE_CONTAINER:-}"
[ -n "$container" ] || { echo "pg-dump-service.sh: PG_SERVICE_CONTAINER is not set (the Postgres service container id)" >&2; exit 2; }
[[ "$container" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || { echo "pg-dump-service.sh: '$container' is not a container id or name" >&2; exit 2; }
exec docker exec -i "$container" pg_dump "$@"
