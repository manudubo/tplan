variable "kc_url" {
  description = "Keycloak base URL used by Terraform (admin API). Include the relative path in single-host mode, e.g. https://box.tailnet.ts.net/auth"
  type        = string
  default     = "http://localhost:8080"
}

variable "kc_admin_user" {
  type    = string
  default = "admin"
}

variable "kc_admin_pass" {
  type      = string
  sensitive = true
}

# Only for a local Keycloak with a self-signed certificate. Never in production:
# the admin password travels over this connection.
variable "kc_tls_insecure_skip_verify" {
  type    = bool
  default = false
}

# ---------------------------------------------------------------------------
# Profile: everything that differs between a laptop and the internet-facing
# instance hangs off this one switch, and production values are enforced by
# preconditions in main.tf (not just documented).
# ---------------------------------------------------------------------------
variable "profile" {
  description = "local (developer machine, test users, localhost redirects) or production (internet-facing)"
  type        = string
  default     = "local"

  validation {
    condition     = contains(["local", "production"], var.profile)
    error_message = "profile must be \"local\" or \"production\"."
  }
}

# SEC-17: realm sslRequired. "external" lets private/loopback clients use plain HTTP
# (needed for local http://localhost:8080). Production must be "all" (enforced), with
# the reverse proxy forwarding X-Forwarded-Proto and Keycloak trusting it
# (KC_PROXY_HEADERS=xforwarded); otherwise every login fails with "HTTPS required".
variable "ssl_required" {
  description = "Realm sslRequired: external (local) or all (production)"
  type        = string
  default     = "external"

  validation {
    condition     = contains(["external", "all"], var.ssl_required)
    error_message = "ssl_required must be \"external\" (local) or \"all\" (production); \"none\" is not allowed."
  }
}

# Browser origins of the SPA (exact origins, no path). Default: the Pages origin in
# config/deploy-defaults.json. Redirect URIs are built as <origin><app_base_path><page>.
variable "app_origins" {
  description = "Exact https origins serving the frontend (default: config/deploy-defaults.json pagesOrigin)"
  type        = list(string)
  default     = null

  validation {
    condition = var.app_origins == null ? true : alltrue([
      for o in var.app_origins : can(regex("^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?$", o))
    ])
    error_message = "app_origins entries must be exact lower-case https origins without path or trailing slash, e.g. https://<user>.github.io."
  }
}

# HOST-FE-01: additional frontends registered next to app_origins[0] + app_base_path, each with its
# own path: "https://<host>" (served at /) or "https://<host>/<path>/" (trailing slash). Used while
# moving the site between GitHub Pages (https://<user>.github.io/tplan/) and the server
# (https://<host>/). They get exact redirect URIs for every login page, post-logout URIs and a web
# origin, nothing wider. The kit fills it from FRONTEND_ORIGIN_EXTRA / FRONTEND_PAGES_ALSO.
variable "extra_app_urls" {
  description = "Extra frontends: exact https origin with an optional /path/ (no wildcards)"
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for u in var.extra_app_urls : can(regex("^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:[0-9]{1,5})?(/([A-Za-z0-9._-]+/)*)?$", u))
    ])
    error_message = "extra_app_urls entries must be lower-case https URLs: an exact host, optionally followed by /path/ segments ending with / (no query, no wildcard), e.g. https://box.tailnet.ts.net or https://example.org/site/."
  }

  validation {
    condition     = alltrue([for u in var.extra_app_urls : !can(regex("/\\.\\.?/", u))])
    error_message = "extra_app_urls entries must not contain . or .. path segments."
  }
}

variable "app_base_path" {
  description = "Path the SPA is served under (default: config/deploy-defaults.json appBasePath)"
  type        = string
  default     = null

  validation {
    condition     = var.app_base_path == null ? true : can(regex("^/([A-Za-z0-9._-]+/)*$", var.app_base_path))
    error_message = "app_base_path must start and end with / (e.g. /tplan/)."
  }
}

# Vite dev/preview origins; only used by the local profile.
variable "local_dev_origins" {
  type    = list(string)
  default = ["http://localhost:5173"]
}

# WebAuthn relying party id. Passkeys are bound to it FOREVER: changing it later
# invalidates every registered passkey. Set it to the registrable host that serves
# Keycloak (the hostname only — no scheme, port or path; in single-host mode the
# /auth path does not matter) BEFORE anyone registers a passkey in production.
variable "webauthn_rp_id" {
  description = "WebAuthn rpId: the Keycloak host name, e.g. box.tailnet.ts.net or auth.example.org (localhost for local)"
  type        = string
  default     = "localhost"

  validation {
    condition     = can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$", var.webauthn_rp_id))
    error_message = "webauthn_rp_id must be a bare lower-case host name (no scheme, port, path or trailing dot)."
  }
}

# Public Keycloak URL as browsers see it (realm frontendUrl), e.g.
# https://box.tailnet.ts.net/auth or https://auth.example.org. Empty = let
# Keycloak derive it from KC_HOSTNAME (recommended when KC_HOSTNAME is set).
variable "frontend_url" {
  type    = string
  default = ""

  validation {
    condition     = var.frontend_url == "" || can(regex("^https://[a-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._-]+)*$", var.frontend_url))
    error_message = "frontend_url must be empty or an https URL without trailing slash."
  }
}

# Self-service sign-up (REG-01/05). Default: on locally, OFF in production. Turning it
# on in production is an explicit opt-in that main.tf preconditions accept only with
# the abuse controls in place (TLS SMTP, brute-force lockouts at <= 10 failures, the
# recovery client, a >= 12 character password policy). The API refuses unverified
# e-mail addresses (backend) and scripts/purge-unverified.sh removes never-verified
# accounts. Keycloak has no sign-up rate limit of its own and stock Caddy has no rate
# limiter: see docs/SELF-HOSTING.md "Open sign-up" for the limits and what is missing.
variable "registration_allowed" {
  description = "Allow self-registration (default: true for local, false for production)"
  type        = bool
  default     = null
}

# REG-04: optional Google reCAPTCHA (v2 checkbox or v3) on the registration form.
# Both keys or neither; the secret only via TF_VAR_recaptcha_secret_key, never in git.
variable "recaptcha_site_key" {
  description = "reCAPTCHA site key for the registration form (empty = no captcha)"
  type        = string
  default     = ""

  validation {
    condition     = can(regex("^[A-Za-z0-9_-]{0,100}$", var.recaptcha_site_key))
    error_message = "recaptcha_site_key must be empty or a reCAPTCHA site key (letters, digits, _ and -)."
  }
}

variable "recaptcha_secret_key" {
  description = "reCAPTCHA secret key (TF_VAR_recaptcha_secret_key)"
  type        = string
  sensitive   = true
  default     = null
}

variable "require_recaptcha" {
  description = "Fail the plan unless reCAPTCHA keys are provided (for an internet-facing sign-up)"
  type        = bool
  default     = false
}

# REG-06: confidential client travelmap-recovery (realm-management/manage-users only)
# used by the backend to set a password after an e-mail code. Default: true.
variable "create_recovery_client" {
  type    = bool
  default = null
}

# Keycloak password policy. Default per profile (see locals in main.tf).
variable "password_policy" {
  type    = string
  default = null
}

# Brute-force detection: temporary lockouts only (a permanent lockout lets anyone who
# knows a username lock its owner out from the internet). Default per profile.
variable "brute_force_max_login_failures" {
  type    = number
  default = null

  validation {
    condition     = var.brute_force_max_login_failures == null ? true : (var.brute_force_max_login_failures >= 3 && var.brute_force_max_login_failures <= 50)
    error_message = "brute_force_max_login_failures must be between 3 and 50."
  }
}

# KC-BF-01: brute-force escalation. The defaults are exactly what the realm has today. Keycloak's wait
# grows by 60 s per failure past brute_force_max_login_failures, up to the maximum wait, and the failure
# counter resets after the reset time without a failure.
#
# brute_force_max_temporary_lockouts is the dangerous knob: with 0 (default) every lockout is temporary
# and ends by itself; above 0, after that many temporary lockouts Keycloak 26 locks the account for good
# until an admin unlocks it (console, Users, Unlock; or enable the user). Anyone who knows an e-mail
# address can trigger that, and a passkey-only account has no self-service way back in, so only raise it
# with the owner's console reachable (docs/SELF-HOSTING.md "Brute-force escalation": suggested 5 for
# production, keep 0 on a local realm because the e2e suites fail logins on purpose).
variable "brute_force_max_temporary_lockouts" {
  description = "Temporary lockouts before the lockout becomes permanent (0 = never permanent)"
  type        = number
  default     = 0

  validation {
    condition     = var.brute_force_max_temporary_lockouts >= 0 && var.brute_force_max_temporary_lockouts <= 20 && floor(var.brute_force_max_temporary_lockouts) == var.brute_force_max_temporary_lockouts
    error_message = "brute_force_max_temporary_lockouts must be a whole number from 0 to 20."
  }
}

variable "brute_force_max_failure_wait_seconds" {
  description = "Longest temporary lockout, in seconds (default 900 = 15 minutes)"
  type        = number
  default     = 900

  validation {
    condition     = var.brute_force_max_failure_wait_seconds >= 60 && var.brute_force_max_failure_wait_seconds <= 86400 && floor(var.brute_force_max_failure_wait_seconds) == var.brute_force_max_failure_wait_seconds
    error_message = "brute_force_max_failure_wait_seconds must be a whole number of seconds from 60 to 86400."
  }
}

variable "brute_force_failure_reset_seconds" {
  description = "Seconds without a failed sign-in after which the failure counter resets (default 43200 = 12 hours)"
  type        = number
  default     = 43200

  validation {
    condition     = var.brute_force_failure_reset_seconds >= 60 && var.brute_force_failure_reset_seconds <= 604800 && floor(var.brute_force_failure_reset_seconds) == var.brute_force_failure_reset_seconds
    error_message = "brute_force_failure_reset_seconds must be a whole number of seconds from 60 to 604800."
  }
}

# KC-BF-01: concurrent sessions per user (Keycloak's `user-session-limits` authenticator, session-limits.tf).
# 0 (default) adds nothing to the browser flow.
variable "user_session_limit" {
  description = "Most concurrent sessions one user may hold in the realm (0 = no limit, nothing added to the flow)"
  type        = number
  default     = 0

  validation {
    condition     = var.user_session_limit >= 0 && var.user_session_limit <= 50 && floor(var.user_session_limit) == var.user_session_limit
    error_message = "user_session_limit must be a whole number from 0 to 50."
  }
}

variable "user_session_limit_behavior" {
  description = "What happens at the limit: terminate_oldest (the new sign-in wins) or deny (the new sign-in is refused)"
  type        = string
  default     = "terminate_oldest"

  validation {
    condition     = contains(["terminate_oldest", "deny"], var.user_session_limit_behavior)
    error_message = "user_session_limit_behavior must be terminate_oldest or deny."
  }
}

# Confidential "japan-trip-worker" client with manage-users (local E2E admin
# fixtures). Default: true locally, false in production.
variable "create_worker_client" {
  type    = bool
  default = null
}

# ---------------------------------------------------------------------------
# Realm SMTP (verification and reset-password emails). Gmail with an app
# password works without a domain: host smtp.gmail.com, port 587 + starttls
# (or 465 + ssl), user = from = the Gmail address. The password only ever
# comes from a var-file or TF_VAR_smtp_password, never from git.
# ---------------------------------------------------------------------------
variable "smtp_host" {
  type    = string
  default = "mailpit"
}

variable "smtp_port" {
  type    = number
  default = 1025
}

# One sender for every e-mail (MAIL-01). Self-host: do not set these by hand; set
# MAIL_FROM / MAIL_FROM_NAME in deploy/selfhost/.env and run keycloak-apply.sh, which
# passes the same pair to the backend. Gmail rewrites From to the account address, so
# with Gmail smtp_from must equal smtp_user.
variable "smtp_from" {
  description = "Sender address of every Keycloak e-mail (a plain address, not \"Name <addr>\")"
  type        = string
  default     = "noreply@japan-trip.local"

  validation {
    condition     = can(regex("^[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\\.)+[A-Za-z]{2,}$", var.smtp_from))
    error_message = "smtp_from must be a plain e-mail address such as you@example.com (put the display name in smtp_from_display_name)."
  }
}

variable "smtp_from_display_name" {
  description = "Display name shown next to the sender address"
  type        = string
  default     = "Japan Trip"

  validation {
    condition     = !can(regex("[\"\\\\<>[:cntrl:]]", var.smtp_from_display_name))
    error_message = "smtp_from_display_name must not contain quotes, backslashes, angle brackets or control characters."
  }
}

variable "smtp_starttls" {
  type    = bool
  default = false
}

variable "smtp_ssl" {
  description = "Implicit TLS (port 465)"
  type        = bool
  default     = false
}

variable "smtp_user" {
  type    = string
  default = ""
}

variable "smtp_password" {
  type      = string
  sensitive = true
  default   = null
}

# ---------------------------------------------------------------------------
# Playwright test users (local profile only; production refuses to create them).
# SEC-19: no password defaults that could be published; null = not provided, and a
# precondition requires them whenever test users are created.
# ---------------------------------------------------------------------------
variable "create_test_users" {
  description = "Seed the Playwright test users (default: true for local, must be false for production)"
  type        = bool
  default     = null
}

variable "e2e_test_password" {
  description = "Password for e2e-test@local Playwright test user"
  type        = string
  sensitive   = true
  default     = null
}

variable "e2e_otp_password" {
  description = "Password for otp-test@local Playwright test user"
  type        = string
  sensitive   = true
  default     = null
}

variable "testuser_password" {
  description = "Password for testuser Playwright test user"
  type        = string
  sensitive   = true
  default     = null
}

variable "new_user_test_password" {
  description = "Password for new_user_test Playwright test user"
  type        = string
  sensitive   = true
  default     = null
}

variable "trip_edit_test_user_password" {
  description = "Password for trip_edit_test_user Playwright test user"
  type        = string
  sensitive   = true
  default     = null
}

variable "e2e_session_password" {
  description = "Password for session-test@local Playwright test user"
  type        = string
  sensitive   = true
  default     = null
}

# ---------------------------------------------------------------------------
# Sessions and "Remember me" (opt-in). Defaults are the previous behaviour: no
# checkbox, 30 minutes idle, 10 hours max. Longer sessions mean a stolen unlocked
# phone stays signed in longer; production refuses anything above 90 days (2160h).
# Recommended if you want the phone to stay signed in: remember_me = true,
# sso_session_idle_timeout_remember_me = "720h" (30 days),
# sso_session_max_lifespan_remember_me = "2160h" (90 days). Values are <n>s, <n>m or <n>h
# (no days), so 30 days is 720h. Cross-checks live in main.tf (realm preconditions).
# ---------------------------------------------------------------------------
variable "remember_me" {
  description = "Show the Remember me checkbox on the login page and use the remember-me lifetimes when it is ticked"
  type        = bool
  default     = false
}

variable "sso_session_idle_timeout" {
  description = "SSO session idle timeout (<n>s|m|h)"
  type        = string
  default     = "30m"

  validation {
    condition     = can(regex("^[1-9][0-9]{0,5}[smh]$", var.sso_session_idle_timeout))
    error_message = "sso_session_idle_timeout must look like 30m, 10h or 600s (no days: 30 days is 720h)."
  }
}

variable "sso_session_max_lifespan" {
  description = "SSO session max lifespan (<n>s|m|h)"
  type        = string
  default     = "10h"

  validation {
    condition     = can(regex("^[1-9][0-9]{0,5}[smh]$", var.sso_session_max_lifespan))
    error_message = "sso_session_max_lifespan must look like 10h or 600m (no days: 30 days is 720h)."
  }
}

variable "sso_session_idle_timeout_remember_me" {
  description = "Idle timeout when Remember me is ticked (null = not managed; required when remember_me = true)"
  type        = string
  default     = null

  validation {
    condition     = var.sso_session_idle_timeout_remember_me == null ? true : can(regex("^[1-9][0-9]{0,5}[smh]$", var.sso_session_idle_timeout_remember_me))
    error_message = "sso_session_idle_timeout_remember_me must look like 720h (no days: 30 days is 720h)."
  }
}

variable "sso_session_max_lifespan_remember_me" {
  description = "Max lifespan when Remember me is ticked (null = not managed; required when remember_me = true)"
  type        = string
  default     = null

  validation {
    condition     = var.sso_session_max_lifespan_remember_me == null ? true : can(regex("^[1-9][0-9]{0,5}[smh]$", var.sso_session_max_lifespan_remember_me))
    error_message = "sso_session_max_lifespan_remember_me must look like 2160h (no days: 90 days is 2160h)."
  }
}

# ---------------------------------------------------------------------------
# Refresh-token rotation (docs/design/SESSION-MANAGEMENT.md gap G6, RFC 9700 4.14).
# On by default (SESS-AUDIT-01, RFC 9700 2.2.2): every refresh issues a new refresh token
# and the old one is revoked; presenting a revoked one kills the whole session chain.
# false = the previous behaviour (an old refresh token stays usable until the session ends).
# The app is safe with it (each tab does its own code exchange and keeps its tokens
# in memory; keycloak-js queues concurrent updateToken calls into ONE request). The
# one real risk is a refresh whose response is lost on a flaky network: the retry
# would present the old token. refresh_token_max_reuse = 1 (the default when
# rotating) tolerates exactly that one retry. Takes effect for new refreshes only;
# existing sessions keep working.
# ---------------------------------------------------------------------------
variable "revoke_refresh_token" {
  description = "Rotate refresh tokens: each refresh revokes the previous refresh token (RFC 9700 4.14)"
  type        = bool
  default     = true
}

variable "refresh_token_max_reuse" {
  description = "How many times an already-used refresh token is still accepted when revoke_refresh_token = true (null = 1; 0 = strict single use). Must stay null/0 when rotation is off"
  type        = number
  default     = null

  validation {
    condition     = var.refresh_token_max_reuse == null ? true : (var.refresh_token_max_reuse == floor(var.refresh_token_max_reuse) && var.refresh_token_max_reuse >= 0 && var.refresh_token_max_reuse <= 3)
    error_message = "refresh_token_max_reuse must be a whole number from 0 to 3 (1 covers one retry after a lost response; more weakens rotation)."
  }
}

# ---------------------------------------------------------------------------
# Discoverable passkeys. Provider >= 5.10 deprecates require_resident_key in favour of
# discoverable_credential, which only a Keycloak >= 26.7.0 accepts (the apply fails with
# "not supported by your Keycloak version" on older servers). The deployed image is 26.6.1
# (keycloak/Dockerfile, deploy/selfhost/keycloak/Dockerfile): keep this false until it
# is upgraded, then set true. Same meaning either way: passkeys are discoverable.
# ---------------------------------------------------------------------------
variable "webauthn_discoverable_credential" {
  description = "Use discoverable_credential = required instead of the deprecated require_resident_key = Yes (needs Keycloak >= 26.7.0)"
  type        = bool
  default     = false
}

# PWD-OTP-02a: how long after sign-in an application-initiated action (kc_action=UPDATE_PASSWORD,
# used by the password-backup card) may run before Keycloak asks the user to sign in again.
# Keycloak's own default is 300; 0 re-authenticates once the sign-in is a second old. A realm "Maximum Authentication
# Age" password policy, if set, wins over this value.
variable "password_change_max_auth_age" {
  description = "Seconds after sign-in during which kc_action=UPDATE_PASSWORD runs without a new sign-in (0 = ask again once the sign-in is more than a second old)"
  type        = number
  default     = 120

  validation {
    condition     = var.password_change_max_auth_age >= 0 && var.password_change_max_auth_age <= 3600 && floor(var.password_change_max_auth_age) == var.password_change_max_auth_age
    error_message = "password_change_max_auth_age must be a whole number of seconds from 0 to 3600."
  }
}

# KC-EVENTS-01: Keycloak's own security notices. Password changes made on Keycloak's pages
# (kc_action=UPDATE_PASSWORD, "forgot password"), and passkeys added or removed, do not go through
# the backend, so the backend cannot mail about them (it mails about the changes IT makes, and
# those raise no Keycloak user event: see docs/design/EMAIL-TEMPLATES.md "Security notices").
# Turning this on adds Keycloak's `email` event listener to the realm. Two things are NOT in
# Terraform and must be in place first, or the listener also mails about sign-in failures:
#   - Keycloak started with  spi-events-listener--email--include-events=UPDATE_CREDENTIAL,REMOVE_CREDENTIAL
#     (env KC_SPI_EVENTS_LISTENER__EMAIL__INCLUDE_EVENTS; deploy/selfhost/docker-compose.prod.yml and
#     scripts/ci/keycloak-flow.sh set it). The realm's own "enabled event types" does not filter listeners.
#   - an SMTP server (smtp_host), as for every other Keycloak e-mail.
# Default false for a Keycloak this module does not start; deploy/selfhost turns it on (SECURITY_NOTICE_EMAILS).
variable "security_notice_emails" {
  description = "Add Keycloak's `email` event listener: mail the owner when a password/passkey is changed or removed on Keycloak's own pages"
  type        = bool
  default     = false
}

# KC-EVENTS-01 / audit: optionally STORE credential-change events (UPDATE_CREDENTIAL, REMOVE_CREDENTIAL only: no
# sign-in events, no admin events) so a credential change can be audited later. Stored rows hold user id, IP and
# credential type, never a secret; they expire after credential_events_retention_days.
variable "store_credential_events" {
  description = "Store credential-change user events (default false: nothing stored)"
  type        = bool
  default     = false
}

variable "credential_events_retention_days" {
  description = "Days stored credential events are kept"
  type        = number
  default     = 90

  validation {
    condition     = var.credential_events_retention_days >= 1 && var.credential_events_retention_days <= 365 && floor(var.credential_events_retention_days) == var.credential_events_retention_days
    error_message = "credential_events_retention_days must be a whole number of days from 1 to 365."
  }
}

# KC-EV-01: wider, opt-in event storage for investigating sign-in problems and lockouts. Adds LOGIN, LOGIN_ERROR,
# REGISTER, REGISTER_ERROR, CODE_TO_TOKEN_ERROR, REFRESH_TOKEN_ERROR and the two lockout types
# (USER_DISABLED_BY_TEMPORARY_LOCKOUT, USER_DISABLED_BY_PERMANENT_LOCKOUT) to the two credential types. Rows hold
# user id, client, IP and error code, never a password or token, and expire after security_events_retention_days.
# It supersedes store_credential_events (a superset) and its retention. Keycloak has ONE expiry for the realm
# (user and admin events), so the retention below also applies to admin events when those are stored.
variable "store_security_events" {
  description = "Store sign-in, sign-up, token-exchange failure and lockout user events (default false: nothing stored beyond store_credential_events)"
  type        = bool
  default     = false
}

variable "security_events_retention_days" {
  description = "Days stored security events (and admin events, if stored) are kept"
  type        = number
  default     = 30

  validation {
    condition     = var.security_events_retention_days >= 1 && var.security_events_retention_days <= 365 && floor(var.security_events_retention_days) == var.security_events_retention_days
    error_message = "security_events_retention_days must be a whole number of days from 1 to 365."
  }
}

# KC-EV-01: admin events (who changed what in the console or the Admin API). Stored WITHOUT representations
# (admin_events_details_enabled stays false in every case): a representation can carry a client secret, a
# credential or an SMTP password.
variable "store_admin_events" {
  description = "Store admin events without their representation (default false)"
  type        = bool
  default     = false
}

# KC-UP-01: declare avatar_url and preferences in the realm user profile (user-profile.tf has the
# findings). "off" (default) changes nothing; "admin_edit" declares them view for admin and user, edit for the
# admin only (no new field on the registration form or the account console); "user_edit" lets the user edit them
# too (check the registration page first).
variable "user_profile_extra_attributes" {
  description = "Declare avatar_url and preferences in the user profile: off, admin_edit or user_edit"
  type        = string
  default     = "off"

  validation {
    condition     = contains(["off", "admin_edit", "user_edit"], var.user_profile_extra_attributes)
    error_message = "user_profile_extra_attributes must be off, admin_edit or user_edit."
  }
}

variable "user_profile_declare_locale" {
  description = "Also declare the locale attribute explicitly (view/edit user and admin, values en and es)"
  type        = bool
  default     = false
}

# KC-UP-01: null = unmanaged attributes disabled (Keycloak's default and the realm's value today). Keep it:
# ENABLED lets any signed-in user write arbitrary attributes through the Account API, and the profile mappers
# turn attributes into claims. ADMIN_EDIT / ADMIN_VIEW exist for completeness.
variable "unmanaged_attribute_policy" {
  description = "Keycloak unmanaged attribute policy: null (disabled), ADMIN_VIEW, ADMIN_EDIT or ENABLED"
  type        = string
  default     = null

  validation {
    condition     = var.unmanaged_attribute_policy == null ? true : contains(["ENABLED", "ADMIN_EDIT", "ADMIN_VIEW"], var.unmanaged_attribute_policy)
    error_message = "unmanaged_attribute_policy must be null (disabled), ENABLED, ADMIN_EDIT or ADMIN_VIEW."
  }
}

# KC-POL-01 (client-policies.tf). All three switches default to what the realm has today.
#
# frontend_dedicated_scope: a client scope `japan-trip-frontend`, attached to the SPA client as a default scope,
# holding its audience mapper. It makes the audience claim independent of the client's own mapper and of
# full_scope_allowed, and it is what the client policy keys on. Attaching it replaces the client's default
# scopes with frontend_default_scopes plus this one (the provider resource is authoritative): compare that list
# with the client's "Client scopes" tab BEFORE applying (docs/SELF-HOSTING.md "Client policies").
variable "frontend_dedicated_scope" {
  description = "Create the japan-trip-frontend client scope (audience mapper) and attach it to the SPA client"
  type        = bool
  default     = false
}

variable "frontend_default_scopes" {
  description = "Default client scopes the SPA client must keep (Keycloak 26.x realm defaults); the dedicated scope is added to them"
  type        = list(string)
  default     = ["acr", "basic", "email", "profile", "roles", "web-origins"]
}

variable "frontend_full_scope_allowed" {
  description = "Full scope allowed on the SPA client (true = every realm role in the token, today's value)"
  type        = bool
  default     = true
}

# IDP-03 / AI-10: the account-client roles in the SPA's token, cloned as v2 (account-roles-v2.tf). Both keep today's realm.
variable "frontend_account_scope_v2" {
  description = "Create the client scope japan-trip-frontend-account-v2 (account/view-profile only), attached to no client until frontend_account_roles = \"v2\""
  type        = bool
  default     = false
}

variable "frontend_account_roles" {
  description = "Pointer for the SPA's account-client roles with full scope off: v1 = manage-account and view-profile mapped on the client (today); v2 = the scope japan-trip-frontend-account-v2 (view-profile only). Rollback = v1."
  type        = string
  default     = "v1"

  validation {
    condition     = contains(["v1", "v2"], var.frontend_account_roles)
    error_message = "frontend_account_roles must be \"v1\" or \"v2\"."
  }
}

# Client policy (profile + policy): public clients carrying the dedicated scope must use PKCE S256 and a
# secure session (state and nonce). Needs frontend_dedicated_scope: the policy condition is that scope.
variable "client_policies_enabled" {
  description = "Create the client policy profile and policy for the SPA client (needs frontend_dedicated_scope)"
  type        = bool
  default     = false
}

# OWNER-ADMIN-01: the owner's Keycloak console account (realm master, role admin; see main.tf).
# Both or neither. Never commit them: the self-host kit passes the password only through
# TF_VAR_owner_admin_password; for local use keep them in local.tfvars (gitignored).
variable "owner_admin_username" {
  description = "Username of the owner's account in the master realm (null = no account). 3-64 chars: lowercase letters, digits, . _ -; not \"admin\" (the bootstrap account)."
  type        = string
  default     = null

  validation {
    condition     = var.owner_admin_username == null || (can(regex("^[a-z0-9][a-z0-9._-]{2,63}$", var.owner_admin_username)) && var.owner_admin_username != "admin")
    error_message = "owner_admin_username must be 3-64 characters (lowercase letters, digits, . _ -), start with a letter or digit, and must not be \"admin\" (that is Keycloak's bootstrap account)."
  }
}

variable "owner_admin_password" {
  description = "Initial password of the owner's master-realm account (TF_VAR_owner_admin_password). Stored in Terraform state; applied only at creation."
  type        = string
  sensitive   = true
  default     = null

  validation {
    condition     = var.owner_admin_password == null ? true : length(var.owner_admin_password) >= 14
    error_message = "owner_admin_password must be at least 14 characters."
  }
}

variable "owner_admin_email" {
  description = "Optional e-mail of the owner's master-realm account (informational; no mail is sent)."
  type        = string
  default     = null

  validation {
    condition     = var.owner_admin_email == null || can(regex("^[^@[:space:]]+@[^@[:space:]]+$", var.owner_admin_email))
    error_message = "owner_admin_email must look like an e-mail address."
  }
}

# MASTER-PASSKEY-01: opt-in passkey sign-in for the MASTER realm (the Keycloak admin console).
# Off by default: nothing about the master realm is managed unless this is true. When on, Terraform
# (a) imports the master realm and changes ONLY its passwordless WebAuthn policy (rpId =
# webauthn_rp_id: one Keycloak host serves every realm, so master needs no variable of its own) and
# (b) adds a master browser flow where a user WITH a passkey may use it and a user with only a
# password keeps the password form. The bootstrap admin (password only) therefore still signs in;
# keycloak-apply.sh uses the admin-cli direct-grant flow, which this never touches.
# docs/SELF-HOSTING.md "Passkey for the console".
variable "master_passkeys_enabled" {
  description = "Allow passkey sign-in and registration in the master realm (default false = master untouched). Needs webauthn_rp_id = the public Keycloak host; the first apply needs the master realm import (docs/SELF-HOSTING.md)."
  type        = bool
  default     = false
}

# MASTER-MFA-01: a second factor required for the admin console (master realm), opt-in, both off by default.
# Needs master_passkeys_enabled. docs/security/mfa-master-realm.md; flow in master-mfa.tf.
variable "master_mfa_flow_enabled" {
  description = "Create the master browser flow v2 (master-browser-passkey-v2: a passkey, or the password and an OTP code). Unbound until master_browser_flow_version = v2. Needs master_passkeys_enabled."
  type        = bool
  default     = false
}

variable "master_browser_flow_version" {
  description = "The one pointer for the master realm browser flow: v1 = master-browser-passkey (password or passkey), v2 = master-browser-passkey-v2 (second factor required). Rollback = v1."
  type        = string
  default     = "v1"

  validation {
    condition     = contains(["v1", "v2"], var.master_browser_flow_version)
    error_message = "master_browser_flow_version must be \"v1\" or \"v2\"."
  }
}

variable "api_audience" {
  description = "IDP-03 step 1: also put japan-trip-api (the resource server) in the access token's aud, next to japan-trip-frontend. Set the backend's VALID_AUDIENCES to both before turning this on; step 2 drops the old audience."
  type        = bool
  default     = false
}

variable "api_scopes" {
  description = "AI-10: create the optional client scopes tplan:read, tplan:write and tplan:account for clients other than the SPA. They are attached to no client here."
  type        = bool
  default     = false
}

variable "agent_token_exchange" {
  description = "Roadmap ficha 05: create the confidential client tplan-agent-runtime (standard token exchange v2, scope tplan:read) and put it in the SPA token's aud. Needs api_scopes = true. Backend switch: AGENT_TOKEN_EXCHANGE."
  type        = bool
  default     = false
}

variable "enable_mcp" {
  description = "Roadmap ficha 09: create the Keycloak side of the remote MCP server (mcp.tf): the public client tplan-mcp-client, the scope tplan-mcp:read with its audience mapper and the MCP server's own client for token exchange. Needs api_scopes = true and mcp_resource_url. Runbook: docs/security/mcp-remoto-runbook.md."
  type        = bool
  default     = false
}

variable "stepup_flow_enabled" {
  description = "Roadmap 03: create the browser flow v2 (browser-passkey-v2: today's flow under Level of Authentication 1, plus a passkey step at LoA 2 for acr_values=2). Unbound until browser_flow_version = v2. docs/security/stepup-acr-runbook.md."
  type        = bool
  default     = false
}

variable "browser_flow_version" {
  description = "The one pointer for the japan-trip browser flow: v1 = browser-passkey (today), v2 = browser-passkey-v2 (LoA step-up) together with the realm's acr.loa.map. Needs stepup_flow_enabled. Rollback = v1."
  type        = string
  default     = "v1"

  validation {
    condition     = contains(["v1", "v2"], var.browser_flow_version)
    error_message = "browser_flow_version must be \"v1\" or \"v2\"."
  }
}

variable "mcp_resource_url" {
  description = "Canonical URL of the MCP endpoint (RFC 8707 resource), for example https://api.example.com/mcp. No trailing slash, query or fragment. Must equal TPLAN_MCP_RESOURCE of tools/mcp-tplan."
  type        = string
  default     = ""
}

variable "mcp_redirect_uris" {
  description = "Redirect URIs of tplan-mcp-client: Claude's hosted callback and the loopback redirects of Claude Code and other local clients (RFC 8252: Keycloak ignores the port of a loopback redirect; unverified for the name localhost, see the runbook)."
  type        = list(string)
  default     = ["https://claude.ai/api/mcp/auth_callback", "http://localhost/callback", "http://127.0.0.1/callback"]
}
