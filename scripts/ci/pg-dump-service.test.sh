#!/usr/bin/env bash
# Tests for pg-dump-service.sh against a stub docker: it runs pg_dump inside the named service container with the
# arguments unchanged, and refuses to run without a container id or with something that is not one.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
wrapper="$here/pg-dump-service.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fail=0
ok() { echo "ok - $1"; }
bad() { echo "not ok - $1" >&2; fail=1; }

mkdir -p "$work/bin"
cat > "$work/bin/docker" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$STUB_LOG"
echo "pg_dump (PostgreSQL) 18.7"
STUB
chmod +x "$work/bin/docker"
export STUB_LOG="$work/args"

out="$(PATH="$work/bin:$PATH" PG_SERVICE_CONTAINER=abc123 "$wrapper" --version 2>&1)"; rc=$?
if [ "$rc" = 0 ] && [ "$out" = "pg_dump (PostgreSQL) 18.7" ]; then ok "prints what pg_dump in the container prints"; else bad "prints what pg_dump in the container prints ($rc: $out)"; fi
want="$(printf '%s\n' exec -i abc123 pg_dump --version)"
if [ "$(cat "$work/args")" = "$want" ]; then ok "runs docker exec -i <container> pg_dump <args>"; else bad "runs docker exec -i <container> pg_dump <args>: $(cat "$work/args")"; fi

: > "$work/args"
PATH="$work/bin:$PATH" PG_SERVICE_CONTAINER=abc123 "$wrapper" --schema-only --schema=public 'postgresql://postgres:postgres@localhost:5432/db one' >/dev/null 2>&1
want="$(printf '%s\n' exec -i abc123 pg_dump --schema-only --schema=public 'postgresql://postgres:postgres@localhost:5432/db one')"
if [ "$(cat "$work/args")" = "$want" ]; then ok "passes every argument through unchanged (spaces included)"; else bad "passes every argument through unchanged: $(cat "$work/args")"; fi

: > "$work/args"
out="$(PATH="$work/bin:$PATH" PG_SERVICE_CONTAINER='' "$wrapper" --version 2>&1)"; rc=$?
if [ "$rc" = 2 ] && [ ! -s "$work/args" ] && [[ "$out" == *"PG_SERVICE_CONTAINER is not set"* ]]; then ok "refuses without a container id"; else bad "refuses without a container id ($rc: $out)"; fi

out="$(PATH="$work/bin:$PATH" PG_SERVICE_CONTAINER='x; rm -rf /' "$wrapper" --version 2>&1)"; rc=$?
if [ "$rc" = 2 ] && [ ! -s "$work/args" ]; then ok "refuses a value that is not a container id"; else bad "refuses a value that is not a container id ($rc: $out)"; fi

exit "$fail"
