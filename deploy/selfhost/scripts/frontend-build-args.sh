#!/usr/bin/env bash
# Print the build args of the self-hosted frontend (the proxy image of docker-compose.frontend.yml),
# one KEY=VALUE per line, resolved against the current environment the way docker compose does
# (${NAME:-default}: NAME when set and not empty, else default). APP_COMMIT is left out (it is the
# commit, not a setting).
#
#   ./scripts/frontend-build-args.sh
#
# Used on both sides of a release built on GitHub (audit 2026-12-12 OPS-01, OPS-03): the
# release-images workflow builds the proxy image with these args from an empty environment (the
# compose defaults) and records them in the release manifest; deploy-release.sh on the host runs it
# again with .env loaded and refuses the release proxy image when a FEATURE_* or other setting of
# this server would have built a different frontend.
set -euo pipefail
FILE="${FRONTEND_COMPOSE_FILE:-$(cd "$(dirname "$0")/.." && pwd)/docker-compose.frontend.yml}"
[ -f "$FILE" ] || { printf 'frontend-build-args: %s not found\n' "$FILE" >&2; exit 1; }
python3 -I - "$FILE" <<'PY'
import os, re, sys
lines = open(sys.argv[1], encoding="utf-8").read().splitlines()
in_args, indent = False, None
for line in lines:
    if re.match(r'\s*args:\s*$', line):
        in_args, indent = True, None
        continue
    if not in_args or not line.strip() or line.strip().startswith("#"):
        continue
    m = re.match(r'(\s*)([A-Z][A-Z0-9_]*):\s*(.*?)\s*$', line)
    cur = len(line) - len(line.lstrip())
    if indent is None and m:
        indent = cur
    if m is None or cur != indent:
        in_args = False
        continue
    key, raw = m.group(2), m.group(3)
    if key == "APP_COMMIT":
        continue
    def sub(mm):
        name, op, default = mm.group(1), mm.group(2), mm.group(3) or ""
        val = os.environ.get(name)
        if op == ":-":
            return val if val else default
        if op == "-":
            return default if val is None else val
        return val or ""
    print(f"{key}={re.sub(r'\$\{([A-Za-z_][A-Za-z0-9_]*)(:-|-)?([^}]*)\}', sub, raw)}")
PY
