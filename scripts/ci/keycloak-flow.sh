#!/usr/bin/env bash
# Throwaway Keycloak + Terraform realm for the KC-01 regression E2E tests
# (tests/e2e/idp-flow.spec.ts). Used by .github/workflows/keycloak-flow.yml and
# runnable locally with the same commands (see .planning/qa/E2E-DEBT-KC-CI.md).
#
# Usage: scripts/ci/keycloak-flow.sh start|apply|policy|stepup|stop
#
#   start  Generate random secrets, start quay.io/keycloak/keycloak:26.8.1@sha256:3f3c5f8e03c614774b4bd9173b88391fefa4153bfc010d8012d59ad825377332 (start-dev)
#          plus Mailpit (the realm's SMTP sink, for registration/recovery mail)
#          and wait until both answer.
#   apply  terraform init (lock file read-only) + apply terraform/keycloak against it,
#          then write the Playwright env file ($KC_WORK/e2e.env).
#   stepup Roadmap 03, lab only (docs/security/stepup-acr-runbook.md): create the LoA flow browser-passkey-v2
#          (plan must only create), then move the browser pointer to it (plan must only update the binding and
#          the realm's attributes). Nothing is ever destroyed. Not part of the CI job yet.
#   stop   Remove the containers and the work directory.
#
# Environment (all optional):
#   KC_WORK        directory for generated secrets, tfvars and state
#                  (default: $RUNNER_TEMP/keycloak-flow; must be set locally)
#   KC_PORT        HTTP port (default 8080)
#   KC_MGMT_PORT   management port (default 9000)
#   KC_CONTAINER   container name (default kc-flow); Mailpit is "$KC_CONTAINER-mailpit"
#   MAILPIT_SMTP_PORT / MAILPIT_HTTP_PORT  Mailpit ports on 127.0.0.1 (default 1025 / 8025)
#   TERRAFORM      terraform binary (default: terraform)
#
# Secrets (admin password, test-user passwords, worker client secret) are generated
# here, written only to mode-600 files under $KC_WORK and never printed or passed on
# a command line. On GitHub Actions they are also registered with ::add-mask:: so a
# tool that echoes them by accident is redacted.
set -euo pipefail

die() { echo "ERROR: $*" >&2; exit 1; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
KC_IMAGE="quay.io/keycloak/keycloak:26.8.1@sha256:3f3c5f8e03c614774b4bd9173b88391fefa4153bfc010d8012d59ad825377332"
KC_PORT="${KC_PORT:-8080}"
KC_MGMT_PORT="${KC_MGMT_PORT:-9000}"
KC_CONTAINER="${KC_CONTAINER:-kc-flow}"
MAILPIT_CONTAINER="${KC_CONTAINER}-mailpit"
MAILPIT_IMAGE="ghcr.io/axllent/mailpit:v1.32@sha256:0790692be935ea4420d085694f7985b1f692ca6a8771ab0e0bd8ba75ac180498"
MAILPIT_SMTP_PORT="${MAILPIT_SMTP_PORT:-1025}"
MAILPIT_HTTP_PORT="${MAILPIT_HTTP_PORT:-8025}"
TF="${TERRAFORM:-terraform}"
if [ -z "${KC_WORK:-}" ]; then
  [ -n "${RUNNER_TEMP:-}" ] || die "set KC_WORK (or RUNNER_TEMP) to a private directory"
  KC_WORK="$RUNNER_TEMP/keycloak-flow"
fi
KC_URL="http://localhost:${KC_PORT}"

# 24 random bytes, base64url, plus a fixed suffix that satisfies the realm password
# policy (upper case, digit, special character) whatever the random part contains.
gen_password() { printf '%s' "$(openssl rand -base64 24 | tr '+/' '-_' | tr -d '=\n')Aa1!"; }

mask() {
  if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::$1"; fi
}

wait_http_200() {
  local url="$1" tries="$2"
  for _ in $(seq 1 "$tries"); do
    if [ "$(curl -s -o /dev/null -w '%{http_code}' "$url" || true)" = "200" ]; then return 0; fi
    sleep 2
  done
  return 1
}

# IDP-04: the HTTP and management ports must listen on loopback only. Reads the listening
# sockets of the container's network namespace (the host's, with --network host) from
# /proc/net/tcp and tcp6, so it needs no ss on the runner and works with rootless Docker too.
# 0100007F is 127.0.0.1, ...01000000 is ::1 and ...FFFF00000100007F is ::ffff:127.0.0.1.
assert_loopback_only() {
  local sockets port hex open
  if ! sockets="$(docker exec "$KC_CONTAINER" cat /proc/net/tcp /proc/net/tcp6 2>/dev/null)"; then
    echo "::warning::could not read the Keycloak container's sockets: loopback check skipped (IDP-04)"
    return 0
  fi
  for port in "$KC_PORT" "$KC_MGMT_PORT"; do
    hex="$(printf '%04X' "$port")"
    open="$(printf '%s\n' "$sockets" | awk -v p=":$hex" '$4 == "0A" && substr($2, length($2) - 4) == p { print $2 }' \
      | grep -Ev '^(0100007F|00000000000000000000000001000000|0000000000000000FFFF00000100007F):' || true)"
    [ -z "$open" ] || die "Keycloak listens on port $port beyond loopback ($open): set its host to 127.0.0.1 (IDP-04)"
  done
  echo "Keycloak listens on loopback only (ports $KC_PORT and $KC_MGMT_PORT)"
}

cmd_start() {
  umask 077
  mkdir -p "$KC_WORK"
  local admin_pass
  admin_pass="$(gen_password)"
  mask "$admin_pass"
  # --env-file keeps the password out of docker's argv (visible in `ps`).
  printf 'KC_BOOTSTRAP_ADMIN_USERNAME=admin\nKC_BOOTSTRAP_ADMIN_PASSWORD=%s\n' "$admin_pass" > "$KC_WORK/kc.env"
  printf '%s' "$admin_pass" > "$KC_WORK/admin-pass"

  # Pull first, with retries (registry rate limits); `docker run --pull never` below then
  # never pulls on its own.
  "$REPO/scripts/ci/docker-pull-retry.sh" "$KC_IMAGE" "$MAILPIT_IMAGE" || die "could not pull the Keycloak / Mailpit images"

  # Host networking: same command works on the Actions runner and in a sandbox whose
  # dockerd runs with --iptables=false (no published ports). IDP-04: with host networking and
  # no http-host Quarkus listens on 0.0.0.0, and the CI host can be the production server, so
  # this dev-mode Keycloak (admin console, test users) is bound to loopback; the management
  # interface follows http-host. assert_loopback_only below fails the job otherwise.
  docker run -d --pull never --name "$KC_CONTAINER" --network host \
    --env-file "$KC_WORK/kc.env" \
    -e KC_HTTP_HOST=127.0.0.1 \
    -e KC_HTTP_PORT="$KC_PORT" \
    -e KC_HTTP_MANAGEMENT_PORT="$KC_MGMT_PORT" \
    -e KC_SPI_EVENTS_LISTENER__EMAIL__INCLUDE_EVENTS=UPDATE_CREDENTIAL,REMOVE_CREDENTIAL \
    -v "$REPO/keycloak/themes:/opt/keycloak/themes:ro" \
    --health-cmd "bash -c 'exec 3<>/dev/tcp/127.0.0.1/${KC_PORT} && printf \"GET /realms/master HTTP/1.1\\r\\nHost: localhost\\r\\nConnection: close\\r\\n\\r\\n\" >&3 && head -1 <&3 | grep -q 200'" \
    --health-interval 5s --health-timeout 5s --health-retries 30 \
    "$KC_IMAGE" start-dev >/dev/null

  # SMTP sink for the realm (registration, recovery and reset mail); loopback only.
  docker run -d --pull never --name "$MAILPIT_CONTAINER" --network host \
    -e MP_SMTP_BIND_ADDR="127.0.0.1:${MAILPIT_SMTP_PORT}" \
    -e MP_UI_BIND_ADDR="127.0.0.1:${MAILPIT_HTTP_PORT}" \
    "$MAILPIT_IMAGE" >/dev/null
  wait_http_200 "http://127.0.0.1:${MAILPIT_HTTP_PORT}/api/v1/messages" 30 || die "Mailpit did not start"

  for _ in $(seq 1 60); do
    case "$(docker inspect --format '{{.State.Health.Status}}' "$KC_CONTAINER")" in
      healthy) assert_loopback_only; echo "Keycloak is healthy at $KC_URL"; return 0 ;;
      unhealthy) break ;;
    esac
    sleep 3
  done
  docker logs --tail 80 "$KC_CONTAINER" >&2 || true
  die "Keycloak did not become healthy"
}

# terraform apply in $mod with $tfvars. Terraform never prints sensitive values, but the
# log stays quiet unless the apply fails.
tf_apply() {
  if ! "$TF" -chdir="$mod" apply -input=false -auto-approve -no-color -var-file="$tfvars" "$@" \
    > "$KC_WORK/apply.log" 2>&1; then
    tail -n 60 "$KC_WORK/apply.log" >&2
    die "terraform apply $* failed"
  fi
}

import_builtin_scope_mappers() {
  local auth="$KC_WORK/auth-header" token scopes scope_id mappers id
  # Password via stdin and token via a mode-600 header file: neither appears in argv.
  token="$(curl -sS --fail --data-urlencode client_id=admin-cli --data-urlencode username=admin \
      --data-urlencode grant_type=password --data-urlencode "password@$KC_WORK/admin-pass" \
      "$KC_URL/realms/master/protocol/openid-connect/token" | jq -r '.access_token // empty')"
  [ -n "$token" ] || die "could not get an admin token"
  printf 'Authorization: Bearer %s\n' "$token" > "$auth"
  scopes="$(curl -sS --fail -H @"$auth" "$KC_URL/admin/realms/japan-trip/client-scopes")"

  local spec scope name resource
  for spec in "profile|username|keycloak_openid_user_property_protocol_mapper.profile_username" \
              "profile|full name|keycloak_openid_full_name_protocol_mapper.profile_full_name" \
              "email|email|keycloak_openid_user_property_protocol_mapper.email_claim" \
              "email|email verified|keycloak_openid_user_property_protocol_mapper.email_verified"; do
    IFS='|' read -r scope name resource <<< "$spec"
    scope_id="$(jq -r --arg s "$scope" '.[] | select(.name == $s) | .id' <<< "$scopes")"
    [ -n "$scope_id" ] || die "client scope '$scope' not found"
    mappers="$(curl -sS --fail -H @"$auth" "$KC_URL/admin/realms/japan-trip/client-scopes/$scope_id/protocol-mappers/models")"
    id="$(jq -r --arg n "$name" '.[] | select(.name == $n) | .id' <<< "$mappers")"
    [ -n "$id" ] || die "built-in mapper '$name' not found in scope '$scope'"
    "$TF" -chdir="$mod" import -input=false -no-color -var-file="$tfvars" "$resource" \
      "japan-trip/client-scope/$scope_id/$id" > "$KC_WORK/import.log" 2>&1 \
      || { tail -n 30 "$KC_WORK/import.log" >&2; die "terraform import $resource failed"; }
  done
  rm -f "$auth"
}

# KC-POL-01 (terraform/keycloak/client-policies.tf): the realm above has the defaults of the SPA client (full scope on,
# no dedicated scope), which is what the owner's realm has today. Now apply the change the owner is about to make there
# (frontend_dedicated_scope = true, frontend_full_scope_allowed = false; frontend_default_scopes is left at its default)
# and read the PLAN first, the way the owner will: exactly five creations (the scope, its audience mapper, the default-scopes binding
# and the two account-client role mappings that the Account REST API needs once full scope is off), one in-place update of the SPA
# client and no destroy or replacement. A different plan fails the job before anything is applied. The specs then run against the
# final realm (tests/e2e/idp-spa-token.spec.ts checks the tokens and the default scopes it produces).
kc_pol_transition() {
  local plan="$KC_WORK/kcpol.plan" changes
  {
    printf 'frontend_dedicated_scope = true\n'
    printf 'frontend_full_scope_allowed = false\n'
  } >> "$tfvars"
  "$TF" -chdir="$mod" plan -input=false -no-color -var-file="$tfvars" -out="$plan" > "$KC_WORK/plan.log" 2>&1 \
    || { tail -n 60 "$KC_WORK/plan.log" >&2; die "terraform plan for KC-POL-01 failed"; }
  changes="$("$TF" -chdir="$mod" show -json "$plan" | jq -c '[.resource_changes[] | select(.change.actions != ["no-op"] and .change.actions != ["read"]) | {a: .address, x: (.change.actions | join("+"))}] | sort_by(.a)')"
  echo "KC-POL-01 plan: $changes"
  jq -e '
    map(.x) | all(. == "create" or . == "update")
  ' <<< "$changes" > /dev/null || die "KC-POL-01 plan destroys or replaces something: $changes"
  jq -e '
    (map(select(.x == "create") | .a) | sort) == [
      "keycloak_generic_role_mapper.frontend_scope_account_role[\"manage-account\"]",
      "keycloak_generic_role_mapper.frontend_scope_account_role[\"view-profile\"]",
      "keycloak_openid_audience_protocol_mapper.frontend_scope_audience[0]",
      "keycloak_openid_client_default_scopes.japan_trip_frontend[0]",
      "keycloak_openid_client_scope.frontend[0]"
    ] and (map(select(.x == "update") | .a) == ["keycloak_openid_client.japan_trip_frontend"])
  ' <<< "$changes" > /dev/null || die "KC-POL-01 plan is not five creations and one update of the SPA client: $changes"
  if ! "$TF" -chdir="$mod" apply -input=false -no-color "$plan" > "$KC_WORK/apply.log" 2>&1; then
    tail -n 60 "$KC_WORK/apply.log" >&2
    die "terraform apply of the KC-POL-01 plan failed"
  fi
  grep -E '^Apply complete' "$KC_WORK/apply.log"
}

# KC-POL-01 client policy (PKCE S256 + secure session on the clients that have the frontend scope), applied LAST: it makes Keycloak refuse
# authorization requests without PKCE, state or nonce, and several specs build such requests by hand. The real app (keycloak-js) always
# sends all three. The plan must be exactly the policy profile and the policy, created, and nothing else.
cmd_policy() {
  umask 077
  [ -f "$KC_WORK/ci.tfvars" ] || die "run '$0 apply' first"
  tfvars="$KC_WORK/ci.tfvars"
  mod="$KC_WORK/tf/terraform/keycloak" # set by 'apply', which has run in an earlier step of the job
  [ -d "$mod" ] || die "no Terraform work directory: run '$0 apply' first"
  local plan="$KC_WORK/policy.plan" changes
  printf 'client_policies_enabled = true\n' >> "$tfvars"
  "$TF" -chdir="$mod" plan -input=false -no-color -var-file="$tfvars" -out="$plan" > "$KC_WORK/plan.log" 2>&1 \
    || { tail -n 60 "$KC_WORK/plan.log" >&2; die "terraform plan for the client policy failed"; }
  changes="$("$TF" -chdir="$mod" show -json "$plan" | jq -c '[.resource_changes[] | select(.change.actions != ["no-op"] and .change.actions != ["read"]) | {a: .address, x: (.change.actions | join("+"))}] | sort_by(.a)')"
  echo "Client policy plan: $changes"
  jq -e '
    map(select(.x == "create") | .a) == [
      "keycloak_realm_client_policy_profile.frontend_hardening[0]",
      "keycloak_realm_client_policy_profile_policy.frontend_hardening[0]"
    ] and (map(select(.x != "create")) | length) == 0
  ' <<< "$changes" > /dev/null || die "the client policy plan is not exactly the profile and the policy, created: $changes"
  if ! "$TF" -chdir="$mod" apply -input=false -no-color "$plan" > "$KC_WORK/apply.log" 2>&1; then
    tail -n 60 "$KC_WORK/apply.log" >&2
    die "terraform apply of the client policy failed"
  fi
  grep -E '^Apply complete' "$KC_WORK/apply.log"
}

# Roadmap 03 (docs/security/stepup-acr-runbook.md): the two applies of the step-up, each checked before it runs.
cmd_stepup() {
  umask 077
  [ -f "$KC_WORK/ci.tfvars" ] || die "run '$0 apply' first"
  tfvars="$KC_WORK/ci.tfvars"
  mod="$KC_WORK/tf/terraform/keycloak"
  [ -d "$mod" ] || die "no Terraform work directory: run '$0 apply' first"
  local plan="$KC_WORK/stepup.plan" changes
  grep -q '^stepup_flow_enabled' "$tfvars" || printf 'stepup_flow_enabled = true\n' >> "$tfvars"
  "$TF" -chdir="$mod" plan -input=false -no-color -var-file="$tfvars" -out="$plan" > "$KC_WORK/plan.log" 2>&1 \
    || { tail -n 60 "$KC_WORK/plan.log" >&2; die "terraform plan of the step-up clone failed"; }
  changes="$("$TF" -chdir="$mod" show -json "$plan" | jq -c '[.resource_changes[] | select(.change.actions != ["no-op"] and .change.actions != ["read"]) | {a: .address, x: (.change.actions | join("+"))}] | sort_by(.a)')"
  echo "Step-up clone plan: $changes"
  jq -e 'all(.[]; .x == "create" and (.a | test("_v2\\[0\\]$")))' <<< "$changes" > /dev/null \
    || die "the step-up clone plan must only create -v2 objects: $changes"
  "$TF" -chdir="$mod" apply -input=false -no-color "$plan" > "$KC_WORK/apply.log" 2>&1 \
    || { tail -n 60 "$KC_WORK/apply.log" >&2; die "terraform apply of the step-up clone failed"; }
  grep -q '^browser_flow_version' "$tfvars" || printf 'browser_flow_version = "v2"\n' >> "$tfvars"
  "$TF" -chdir="$mod" plan -input=false -no-color -var-file="$tfvars" -out="$plan" > "$KC_WORK/plan.log" 2>&1 \
    || { tail -n 60 "$KC_WORK/plan.log" >&2; die "terraform plan of the browser pointer failed"; }
  changes="$("$TF" -chdir="$mod" show -json "$plan" | jq -c '[.resource_changes[] | select(.change.actions != ["no-op"] and .change.actions != ["read"]) | {a: .address, x: (.change.actions | join("+"))}] | sort_by(.a)')"
  echo "Browser pointer plan: $changes"
  jq -e 'all(.[]; .x == "update" and (.a == "keycloak_authentication_bindings.browser_flow" or .a == "keycloak_realm.japan_trip"))' <<< "$changes" > /dev/null \
    || die "the pointer plan must only update the binding and the realm: $changes"
  "$TF" -chdir="$mod" apply -input=false -no-color "$plan" > "$KC_WORK/apply.log" 2>&1 \
    || { tail -n 60 "$KC_WORK/apply.log" >&2; die "terraform apply of the browser pointer failed"; }
  echo "Step-up applied: browser-passkey-v2 bound, acr.loa.map set. Rollback: browser_flow_version = \"v1\" in $tfvars and apply."
}

cmd_apply() {
  umask 077
  [ -f "$KC_WORK/admin-pass" ] || die "run '$0 start' first"
  local e2e_pw session_pw v
  tfvars="$KC_WORK/ci.tfvars"
  e2e_pw="$(gen_password)"
  session_pw="$(gen_password)"
  {
    printf 'kc_url = "%s"\nkc_admin_user = "admin"\n' "$KC_URL"
    printf 'kc_admin_pass = "%s"\n' "$(cat "$KC_WORK/admin-pass")"
    printf 'ssl_required = "external"\n'
    # KC_IMAGE is >= 26.7.0: exercise the non-deprecated passkey setting (discoverable_credential).
    printf 'webauthn_discoverable_credential = true\n'
    printf 'smtp_host = "127.0.0.1"\nsmtp_port = %s\n' "$MAILPIT_SMTP_PORT"
    printf 'security_notice_emails = true\n' # KC-EVENTS-01 (listener limited by the -e option above)
    # ID-D05: the app deletes passkeys through the backend; Keycloak's delete_credential action is off (the default of
    # delete-credential.tf), written out so a change of the default shows up here. real-stack-account.spec.ts depends on it.
    printf 'delete_credential_action_enabled = false\n'
    printf 'e2e_test_password = "%s"\n' "$e2e_pw"
    printf 'e2e_session_password = "%s"\n' "$session_pw"
    for v in e2e_otp_password testuser_password new_user_test_password trip_edit_test_user_password; do
      printf '%s = "%s"\n' "$v" "$(gen_password)"
    done
  } > "$tfvars"
  mask "$e2e_pw"
  mask "$session_pw"

  # Work on a copy so state, .terraform/ and the plugin cache never land in the checkout.
  # Same layout as the repo: main.tf reads ../../config/deploy-defaults.json.
  rm -rf "$KC_WORK/tf"
  mod="$KC_WORK/tf/terraform/keycloak"
  mkdir -p "$mod" "$KC_WORK/tf/config"
  cp "$REPO"/terraform/keycloak/*.tf "$REPO"/terraform/keycloak/.terraform.lock.hcl "$mod/"
  cp "$REPO"/config/deploy-defaults.json "$KC_WORK/tf/config/"
  "$TF" -chdir="$mod" init -input=false -lockfile=readonly -no-color >/dev/null

  # Fresh bootstrap: Keycloak creates the built-in profile/email scope mappers together
  # with the realm, and mappers.tf manages four of them, so a plain apply fails with
  # "a protocol mapper with name ... already exists". Create the realm first, import
  # those four, then apply everything (import.sh is for adopting a whole existing realm).
  tf_apply -target=keycloak_realm.japan_trip
  import_builtin_scope_mappers
  tf_apply
  grep -E '^Apply complete' "$KC_WORK/apply.log"

  kc_pol_transition

  local worker_secret recovery_secret
  worker_secret="$("$TF" -chdir="$mod" output -raw worker_client_secret)"
  mask "$worker_secret"
  recovery_secret="$("$TF" -chdir="$mod" output -raw recovery_client_secret)"
  mask "$recovery_secret"
  {
    printf 'KEYCLOAK_URL=%s\n' "$KC_URL"
    printf 'KEYCLOAK_REALM=japan-trip\n'
    printf 'E2E_TEST_USERNAME=e2e-test@local\n'
    printf 'E2E_TEST_PASSWORD=%s\n' "$e2e_pw"
    # The worker client has realm-management/manage-users: enough for the kcAdmin fixture
    # (create/delete throwaway users, credentials). Its secret is generated per run.
    printf 'KC_ADMIN_CLIENT_ID=japan-trip-worker\n'
    printf 'KC_ADMIN_CLIENT_SECRET=%s\n' "$worker_secret"
    # travelmap-recovery (manage-users only): the backend's e-mail recovery client,
    # used by tests/e2e/idp-registration.spec.ts when it runs the backend.
    printf 'KC_RECOVERY_CLIENT_ID=travelmap-recovery\n'
    printf 'KC_RECOVERY_CLIENT_SECRET=%s\n' "$recovery_secret"
    printf 'MAILPIT_URL=http://127.0.0.1:%s\n' "$MAILPIT_HTTP_PORT"
    # Path (not the value) of this throwaway Keycloak's master admin password, for the
    # one registration test that closes and reopens sign-up on the realm.
    printf 'KC_MASTER_ADMIN_PASSWORD_FILE=%s\n' "$KC_WORK/admin-pass"
  } > "$KC_WORK/e2e.env"
  wait_http_200 "$KC_URL/realms/japan-trip" 15 || die "realm japan-trip not served after apply"
  echo "Realm japan-trip applied; Playwright env written to $KC_WORK/e2e.env"
}

cmd_stop() {
  docker rm -f "$KC_CONTAINER" "$MAILPIT_CONTAINER" >/dev/null 2>&1 || true
  rm -rf "$KC_WORK"
}

case "${1:-}" in
  start) cmd_start ;;
  apply) cmd_apply ;;
  policy) cmd_policy ;;
  stepup) cmd_stepup ;;
  stop) cmd_stop ;;
  *) die "usage: $0 start|apply|policy|stepup|stop" ;;
esac
