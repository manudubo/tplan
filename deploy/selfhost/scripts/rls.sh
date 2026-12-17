#!/usr/bin/env bash
# Row-level security, table by table (roadmap ficha 06, docs/security/rls-runbook.md). DRY RUN by default.
#
#   ./scripts/rls.sh status                      # each protected table: RLS on/off; the backend role's checks
#   ./scripts/rls.sh enable trips                # say what would change (dry run)
#   ./scripts/rls.sh enable trips --apply        # ALTER TABLE trips ENABLE ROW LEVEL SECURITY
#   ./scripts/rls.sh enable all --apply          # every table that has rls_ policies (migration 0041)
#   ./scripts/rls.sh disable all --apply         # rollback: the policies stay, inert
#   --app-role NAME                              # the backend's role (default travelmap_app)
#
# The protected tables are read from the database (policies named rls_*, created by migration 0041), never from input.
# `enable --apply` refuses unless:
#   - the table has its rls_ policies (the backend was migrated to 0041),
#   - the app role exists and is not a superuser, not BYPASSRLS and owns no protected table (otherwise RLS would be
#     silently ignored for it; docs/security/db-app-role.md creates it),
#   - DB_RLS_CONTEXT=true in .env (the backend sends the request identity; without it every read comes back empty).
# FORCE ROW LEVEL SECURITY is never used: the owner (the migrate service) and the policies' helper functions must
# bypass the policies (see the header of migration 0041).
#
# The database step is a command, replaceable for tests:
#   RLS_SQL_CMD   reads SQL on stdin, prints plain rows (default: psql as postgres in the compose postgres container)
set -euo pipefail
# shellcheck source=SCRIPTDIR/lib/common.sh
. "$(dirname "$0")/lib/common.sh"

usage() { sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; }

ACTION="${1:-}"
[ $# -gt 0 ] && shift
TARGET=""
APPLY=0
APP_ROLE="${RLS_APP_ROLE:-travelmap_app}"
case "$ACTION" in
  status) ;;
  enable|disable)
    TARGET="${1:-}"
    [ -n "$TARGET" ] || die "$ACTION needs a table name or 'all' (see --help)"
    shift
    ;;
  -h|--help|help) usage; exit 0 ;;
  *) die "unknown action '${ACTION}' (status, enable, disable; see --help)" ;;
esac
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1; shift ;;
    --dry-run) APPLY=0; shift ;;
    --app-role) APP_ROLE="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument '$1' (see --help)" ;;
  esac
done
# Names are validated before they reach SQL (and quoted with %I there too).
[[ "$APP_ROLE" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || die "--app-role must be a plain lower-case role name (got '$APP_ROLE')"
[ -z "$TARGET" ] || [ "$TARGET" = all ] || [[ "$TARGET" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || die "bad table name '$TARGET'"

# .env is read, never executed; the environment wins (as docker compose does).
load_env_file "$ENV_FILE" || true

sql() {
  if [ -n "${RLS_SQL_CMD:-}" ]; then
    bash -c "$RLS_SQL_CMD"
  else
    compose exec -T postgres psql -U postgres -d travelmap -v ON_ERROR_STOP=1 -tA -F '|'
  fi
}

PROTECTED_SQL="SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
  FROM pg_class c
 WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
   AND EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname AND p.policyname LIKE 'rls\\_%')
 ORDER BY 1;"
rows="$(printf '%s\n' "$PROTECTED_SQL" | sql)" || die "Could not ask the database (is the stack up? see ./scripts/status.sh). Nothing changed."
[ -n "$rows" ] || die "No table has rls_ policies: migrate first (./scripts/deploy.sh applies migration 0041). Nothing changed."

# Parallel arrays (no associative arrays: bash 3.2 on macOS runs these scripts too).
TABLES=(); ENABLED=(); FORCED=()
while IFS='|' read -r name on forced; do
  [ -n "$name" ] || continue
  TABLES+=("$name"); ENABLED+=("$on"); FORCED+=("$forced")
done <<< "$rows"
index_of() {
  local i
  for i in "${!TABLES[@]}"; do [ "${TABLES[$i]}" = "$1" ] && { printf '%s' "$i"; return 0; }; done
  return 1
}

# The app role: exists? superuser? BYPASSRLS? owner of any protected table?
role_row="$(printf "SELECT r.rolsuper, r.rolbypassrls, (SELECT count(*) FROM pg_class c WHERE c.relowner = r.oid AND c.relnamespace = 'public'::regnamespace AND c.relkind = 'r') FROM pg_roles r WHERE r.rolname = '%s';\n" "$APP_ROLE" | sql)" \
  || die "Could not read the role $APP_ROLE."
role_problem=""
if [ -z "$role_row" ]; then
  role_problem="role $APP_ROLE does not exist (docs/security/db-app-role.md creates it)"
else
  IFS='|' read -r r_super r_bypass r_owns <<< "$role_row"
  if [ "$r_super" = t ]; then role_problem="role $APP_ROLE is a superuser: RLS never applies to it"
  elif [ "$r_bypass" = t ]; then role_problem="role $APP_ROLE has BYPASSRLS: RLS never applies to it"
  elif [ "${r_owns:-0}" != 0 ]; then role_problem="role $APP_ROLE owns ${r_owns} table(s): RLS does not apply to an owner without FORCE"
  fi
fi
switch_on=0
case "$(lc "${DB_RLS_CONTEXT:-false}")" in true|1) switch_on=1 ;; esac

if [ "$ACTION" = status ]; then
  on=0
  for i in "${!TABLES[@]}"; do
    state=off; [ "${ENABLED[$i]}" = t ] && { state=ON; on=$((on + 1)); }
    [ "${FORCED[$i]}" = t ] && state="$state (FORCED: not expected, see the runbook)"
    say "  ${TABLES[$i]}: $state"
  done
  say "  ${on} of ${#TABLES[@]} protected tables have row-level security on"
  if [ -n "$role_problem" ]; then warn "$role_problem"; else ok "role $APP_ROLE: not superuser, not BYPASSRLS, owns no table"; fi
  if [ "$switch_on" = 1 ]; then ok "DB_RLS_CONTEXT=true in .env"; else warn "DB_RLS_CONTEXT is not true in .env: the backend sends no identity"; fi
  exit 0
fi

PICK=()
if [ "$TARGET" = all ]; then
  PICK=("${!TABLES[@]}")
else
  idx="$(index_of "$TARGET")" || die "table '$TARGET' has no rls_ policies (protected tables: ${TABLES[*]}). Nothing changed."
  PICK=("$idx")
fi

if [ "$ACTION" = enable ] && [ "$APPLY" = 1 ]; then
  [ -z "$role_problem" ] || die "Refusing to enable: $role_problem. Nothing changed."
  [ "$switch_on" = 1 ] || die "Refusing to enable: DB_RLS_CONTEXT is not true in .env, so the backend would read nothing. Turn it on first (runbook step 3). Nothing changed."
fi

want=t; verb=ENABLE; [ "$ACTION" = disable ] && { want=f; verb=DISABLE; }
changed=0
for i in "${PICK[@]}"; do
  t="${TABLES[$i]}"
  if [ "${ENABLED[$i]}" = "$want" ]; then
    say "  $t: already ${ACTION}d"
    continue
  fi
  if [ "$APPLY" = 1 ]; then
    printf "SELECT format('ALTER TABLE %%I %s ROW LEVEL SECURITY', '%s') \\gexec\n" "$verb" "$t" | sql >/dev/null \
      || die "ALTER TABLE $t failed; tables before it in this run were changed (run status)."
    say "  $t: ${ACTION}d"
  else
    say "  $t: would ${ACTION} [dry-run]"
  fi
  changed=$((changed + 1))
done
if [ "$APPLY" = 1 ]; then
  ok "${changed} table(s) ${ACTION}d. Check the app now: ./scripts/smoke.sh"
else
  [ "$ACTION" = enable ] && [ -n "$role_problem" ] && warn "--apply would refuse: $role_problem"
  [ "$ACTION" = enable ] && [ "$switch_on" != 1 ] && warn "--apply would refuse: DB_RLS_CONTEXT is not true in .env"
  ok "Dry run: nothing changed (${changed} table(s) to ${ACTION}). Re-run with --apply."
fi
