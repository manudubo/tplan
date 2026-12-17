import type { users, trips, destinations, hotels, days, activities } from '../db/schema';
import type { InferSelectModel, InferInsertModel } from 'drizzle-orm';
import type { Db } from '../db';

// ---------------------------------------------------------------------------
// Inferred row types from Drizzle schema
// ---------------------------------------------------------------------------
export type User = InferSelectModel<typeof users>;
export type NewUser = InferInsertModel<typeof users>;

export type Trip = InferSelectModel<typeof trips>;
export type NewTrip = InferInsertModel<typeof trips>;

export type Destination = InferSelectModel<typeof destinations>;
export type NewDestination = InferInsertModel<typeof destinations>;

export type Hotel = InferSelectModel<typeof hotels>;
export type NewHotel = InferInsertModel<typeof hotels>;

export type Day = InferSelectModel<typeof days>;
export type NewDay = InferInsertModel<typeof days>;

export type Activity = InferSelectModel<typeof activities>;
export type NewActivity = InferInsertModel<typeof activities>;

// ---------------------------------------------------------------------------
// Cloudflare Workers environment bindings
// ---------------------------------------------------------------------------
export interface Env {
  DATABASE_URL: string;
  /** "neon" (HTTP, default on Workers) | "pg" (TCP, Node dev/seed/tests) — ARCH-02 */
  DB_DRIVER?: string;
  /**
   * Row-level security (migration 0041, db/rls.ts): "true" or "1" makes each request send its identity to Postgres
   * (app.user_id and friends) on its own connection. Off by default; needs DB_DRIVER=pg and DATABASE_URL_JOBS.
   */
  DB_RLS_CONTEXT?: string;
  /** A BYPASSRLS role without DDL for the sweeper and the privileged flows; read only when DB_RLS_CONTEXT is on. */
  DATABASE_URL_JOBS?: string;
  /** Planner agent (src/agent/, routes/agent.ts): "true" or "1" turns it on. Off by default (docs/design/agente-planner.md). */
  AI_AGENT_ENABLED?: string;
  /** Places near the hotel (routes/nearby.ts, roadmap ficha 07): "true" or "1" turns the route on. Off by default. */
  PLACES_NEARBY_ENABLED?: string;
  /** Field Web Vitals (routes/web-vitals.ts): "true" or "1" accepts the frontend's sampled beacon. Off by default: 404. */
  WEB_VITALS_BEACON_ENABLED?: string;
  /**
   * BE-08 points 4, 6, 7 and 8 (http/status-v2.ts, docs/api/status-codes-transition.md): "true" or "1" answers the new
   * HTTP statuses. Off by default; the owner turns it on after the frontend that accepts both is deployed.
   */
  API_STATUS_V2?: string;
  /**
   * IDP-03 v2 (docs/security/api-audience-and-scopes.md): "true" or "1" serves GET /api/users/me/passkeys, the account's
   * passkeys read through the service account, so the SPA no longer needs manage-account to list them. Off by default:
   * the route answers 404 and the SPA reads the Account REST API as before.
   */
  PASSKEYS_FROM_BACKEND?: string;
  /**
   * Step-up for the account deletion (account/stepup.ts, docs/design/roadmap/03-step-up-acr-borrado.md): "true" or "1"
   * also asks for `acr` of level 2 (passkey) in the token. Off by default; only with the realm's LoA flow in place.
   */
  STEPUP_REQUIRE_ACR?: string;
  /**
   * Invitation e-mails to every invited address and the resend gap (config/invite-email.ts, docs/design/INVITATIONS.md):
   * "true" or "1" turns them on. Off by default: invitations behave as before 0040.
   */
  INVITE_EMAIL_ENABLED?: string;
  KEYCLOAK_URL: string;
  KEYCLOAK_REALM: string;
  VALID_AUDIENCES: string;        // comma-separated, e.g. "japan-trip-frontend"
  KC_ADMIN_CLIENT_ID: string;     // D-03: worker client credentials
  KC_ADMIN_CLIENT_SECRET: string; // D-03: worker client credentials
  OTP_SECRET: string;             // HMAC-SHA256 key for OTP hashing (D-07)
  RESEND_API_KEY?: string;        // one email provider is required unless ENVIRONMENT=development (SEC-08)
  /** resend | smtp (default: resend if RESEND_API_KEY, else smtp if SMTP_HOST). See auth/otp-email.ts. */
  EMAIL_PROVIDER?: string;
  /**
   * The one sender for all mail (MAIL-01): MAIL_FROM = "addr" or "Name <addr>",
   * MAIL_FROM_NAME = display name. EMAIL_FROM / SMTP_FROM are backward-compatible
   * aliases; see resolveMailSender in auth/otp-email.ts for the rules.
   */
  MAIL_FROM?: string;
  MAIL_FROM_NAME?: string;
  EMAIL_FROM?: string;
  SMTP_FROM?: string;
  SMTP_HOST?: string;
  /** default 587 */
  SMTP_PORT?: string;
  /** starttls (default) | tls | none (development only) */
  SMTP_SECURE?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  /** Public issuer override (default `${KEYCLOAK_URL}/realms/${KEYCLOAK_REALM}`). */
  KEYCLOAK_ISSUER?: string;
  /** Where to fetch signing keys (default derived from KEYCLOAK_URL); may be an internal URL. */
  KEYCLOAK_JWKS_URL?: string;
  /** Comma-separated client ids allowed as `azp` (default: VALID_AUDIENCES). */
  ALLOWED_AZP?: string;
  /**
   * Comma-separated client ids that keep full access without scopes (IDP-03 / AI-10). Default: every client in
   * ALLOWED_AZP. A client in ALLOWED_AZP but not here must carry tplan:read, tplan:write or tplan:account.
   */
  FULL_ACCESS_AZP?: string;
  /** "development" enables localhost CORS + Mailpit; anything else = production (fail-closed). */
  ENVIRONMENT?: string;
  /**
   * Comma-separated exact browser origins allowed by CORS (SEC-23). Unset:
   * the Pages origin from config/deploy-defaults.json. Empty: none.
   */
  ALLOWED_ORIGINS?: string;
  /**
   * Path the frontend is served under, "/" or e.g. "/tplan/" (default: config/deploy-defaults.json
   * appBasePath). Only used to link the recover page from e-mails: the self-hosted frontend lives at "/".
   */
  APP_BASE_PATH?: string;
  /** Proxies in front of the app (default 0 = trust no forwarding header). See middleware/client-ip.ts. */
  TRUSTED_PROXY_HOPS?: string;
  /** Sign-up attempts per address and window the proxy lets through (default 10; 0 = off). See routes/signup-gate.ts. */
  SIGNUP_THROTTLE_LIMIT?: string;
  /** Window of the sign-up throttle in minutes (default 15). */
  SIGNUP_THROTTLE_WINDOW_MIN?: string;
  /** x-forwarded-for (default) | x-real-ip | cf-connecting-ip; read only when TRUSTED_PROXY_HOPS > 0. */
  CLIENT_IP_HEADER?: string;
  /**
   * Block authenticated routes (except /users/me and the e-mail verification
   * endpoints) for accounts without a verified e-mail. Default: true in
   * production, false in development. See config/verified-email.ts.
   */
  REQUIRE_VERIFIED_EMAIL?: string;
  /**
   * Keycloak base URL for the Admin API calls of account recovery (default
   * KEYCLOAK_URL; may be an internal URL such as http://keycloak:8080/auth).
   */
  KEYCLOAK_ADMIN_URL?: string;
  /** Confidential service-account client allowed to reset passwords (default travelmap-recovery). */
  KEYCLOAK_RECOVERY_CLIENT_ID?: string;
  KEYCLOAK_RECOVERY_CLIENT_SECRET?: string;
  /**
   * IDP-01: recovery of an account with passkeys and no password. 'reenrol' (default) e-mails a Keycloak
   * link to register a new passkey and sets no password; 'password' restores the old behaviour.
   */
  RECOVERY_PASSKEY_POLICY?: string;
  /** Uses of the recovery client per window above which `recovery.client_anomaly` is logged (default 5; 0 = off). See observability/recovery-usage.ts. */
  RECOVERY_ALERT_THRESHOLD?: string;
  /** Window of that detection in minutes (default 60). */
  RECOVERY_ALERT_WINDOW_MIN?: string;
  /**
   * HMAC key (at least 32 chars) that pseudonymises the actor of product events (app_events, APPEV-01).
   * Unset or too short: events are still counted, with no actor. Never logged or returned.
   */
  EVENTS_HMAC_SECRET?: string;
  /**
   * File (Node server only) where the Keycloak ids of deleted accounts are appended, one per line, so a
   * restore of an older backup can delete those people again (ACC-01, deploy/selfhost restore.sh). It must
   * live OUTSIDE the backups. Production refuses to delete an account without it; development does not need it.
   */
  DELETION_LEDGER_PATH?: string;
  /** Minutes between the sweeps that finish half-done account deletions (default 15, 0 = off). Node server only. */
  ACCOUNT_SWEEP_INTERVAL_MIN?: string;
  /** EXPERIMENTAL OTP-Token header on code e-mails (draft-goto-otp-token-01). On unless 0/false/off/no. */
  OTP_TOKEN_HEADER?: string;
  /** Contact (email or URL) for the Nominatim User-Agent; required outside development (SEC-18). */
  NOMINATIM_CONTACT?: string;
  /** Product token(s) for the Nominatim User-Agent (default TPlan/1.0). */
  NOMINATIM_USER_AGENT?: string;
  /** Upstream search endpoint (default https://nominatim.openstreetmap.org/search). */
  NOMINATIM_URL?: string;
  /**
   * Roadmap ficha 05: the planner agent acts with a token from OAuth Token Exchange (RFC 8693), not the person's.
   * off (default) | shadow (exchange and log, run as before) | on (no delegated token, no run: 503). auth/token-exchange.ts.
   */
  AGENT_TOKEN_EXCHANGE?: string;
  /** Confidential client that makes the exchange (default tplan-agent-runtime). */
  AGENT_TOKEN_EXCHANGE_CLIENT_ID?: string;
  /** Its secret (client_secret_basic). Never logged. */
  AGENT_TOKEN_EXCHANGE_CLIENT_SECRET?: string;
  /** Audience asked for (default japan-trip-api). */
  AGENT_TOKEN_EXCHANGE_AUDIENCE?: string;
  /** Scopes asked for, space-separated (default tplan:read); the first one is required in the answer. */
  AGENT_TOKEN_EXCHANGE_SCOPE?: string;
  /** Roadmap ficha 04: "log" checks DPoP proofs (RFC 9449) and only logs the outcome; anything else checks nothing. auth/dpop.ts. */
  DPOP_MODE?: string;
  /** Public origin the browser calls (https://host), for the proof's htu behind the proxy. Unset: X-Forwarded-* from trusted proxies. */
  DPOP_PUBLIC_ORIGIN?: string;
}

// ---------------------------------------------------------------------------
// Auth — decoded JWT payload from Keycloak
// ---------------------------------------------------------------------------
export interface KeycloakJwtPayload {
  sub: string;
  iss: string;
  aud?: string | string[];
  /** Keycloak token type claim: "Bearer" for access tokens, "ID" for ID tokens. */
  typ?: string;
  /** Authorized party: the client the token was issued to. */
  azp?: string;
  /** Space-separated OAuth scopes granted to the token (IDP-03 / AI-10, auth/scopes.ts). */
  scope?: string;
  /** Keycloak session id; PWD-OTP-01 keeps this session when it ends the user's others. */
  sid?: string;
  email?: string;
  name: string;
  preferred_username: string;
  email_verified: boolean;
  realm_access?: {
    roles: string[];
  };
  iat: number;
  exp: number;
  nbf?: number;
  /**
   * Seconds since the epoch of the user's last interactive sign-in (OIDC `auth_time`). A refresh keeps
   * it, so it is older than `iat` after one. ACC-01 asks for a recent one before deleting an account.
   */
  auth_time?: number;
  /**
   * Authentication Context Class Reference: with the realm's `acr.loa.map` it is the Level of Authentication of the
   * sign-in ("1" password, "2" passkey). Read only when STEPUP_REQUIRE_ACR is on (account/stepup.ts).
   */
  acr?: string;
}

// ---------------------------------------------------------------------------
// Hono context variable map (set by auth middleware + ensureUserProvisioned)
// ---------------------------------------------------------------------------
export interface ContextVariables {
  user: KeycloakJwtPayload;
  /** DB primary key for the authenticated user — set by ensureUserProvisioned */
  dbUserId: number;
  /** Typed database handle — set by dbMiddleware (M-01) */
  db: Db;
  /** users.email_verified_at of the authenticated user — set by ensureUserProvisioned */
  emailVerifiedAt?: Date | null;
  /** Server-generated id of this request (X-Request-Id, every log line). */
  requestId: string;
}

// ---------------------------------------------------------------------------
// Generic API response shape
// ---------------------------------------------------------------------------
export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
  message?: string;
}
