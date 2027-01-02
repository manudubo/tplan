#!/usr/bin/env bash
# Tests for local-real-stack.sh link_themes: the Keycloak distribution gets every theme of the checkout,
# above all the one the realm uses (terraform/keycloak/main.tf active_login_theme), so `apply` finds it.
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fail=0
ok() { echo "ok - $1"; }
bad() { echo "not ok - $1" >&2; fail=1; }

active="$(sed -n 's/^ *active_login_theme *= *"\([^"]*\)".*/\1/p' "$repo/terraform/keycloak/main.tf")"
if [ -n "$active" ]; then ok "main.tf names the active theme ($active)"; else bad "main.tf names the active theme"; fi

# shellcheck source=scripts/ci/local-real-stack.sh
LRS_DIR="$work/lrs" . "$here/local-real-stack.sh"
mkdir -p "$KC_HOME/themes/japan-trip-v6"   # a stale copy left by an older run is replaced by the link
link_themes

if [ -L "$KC_HOME/themes/$active" ] && [ -f "$KC_HOME/themes/$active/login/theme.properties" ]; then
  ok "the realm's theme is linked from the checkout"
else
  bad "the realm's theme is linked from the checkout ($KC_HOME/themes/$active)"
fi

missing=0
for t in "$repo"/keycloak/themes/*/; do
  [ -L "$KC_HOME/themes/$(basename "$t")" ] || { missing=1; echo "  missing $(basename "$t")" >&2; }
done
if [ "$missing" = 0 ]; then ok "every checkout theme is linked"; else bad "every checkout theme is linked"; fi

link_themes
if [ -L "$KC_HOME/themes/$active" ]; then ok "linking again is idempotent"; else bad "linking again is idempotent"; fi

exit "$fail"
