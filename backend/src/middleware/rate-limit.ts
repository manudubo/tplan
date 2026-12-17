import type { Context, MiddlewareHandler } from 'hono';
import { log } from '../observability/logger';
import { clientIp, ipKey } from './client-ip';
import { recordEvent } from '../observability/app-events';
import { problem } from '../http/problem';

/**
 * Abuse rate limiting.
 *
 * Algorithm: sliding-window counter (the previous fixed window's count,
 * weighted by how much of it still overlaps, plus the current window's
 * count). No 2x burst at window boundaries, O(1) memory per key.
 *
 * Storage is behind `RateLimitStore`:
 *  - `MemoryRateLimitStore` (default) — exact for a single Node process (the
 *    self-hosted backend). Bounded: at most `maxKeys` keys, expired keys are
 *    swept and, if still full, the oldest are evicted, so a flood of distinct
 *    keys (IPv6 rotation, random user ids) cannot exhaust memory.
 *  - On Cloudflare Workers the memory store is per isolate, so it only slows
 *    a single attacker down; for real enforcement install a shared store with
 *    `setRateLimitStore()` at module load (e.g. backed by a Durable Object,
 *    Redis/Upstash or the Workers Rate Limiting binding) and/or add Cloudflare
 *    WAF rate-limiting rules in front. The interface is async for that reason.
 */
export interface RateLimitHit {
  /** Weighted count in the sliding window, including this hit. */
  count: number;
  /** Epoch ms when the current fixed window ends. */
  resetAt: number;
}

export interface RateLimitStore {
  hit(key: string, windowMs: number, now: number): Promise<RateLimitHit> | RateLimitHit;
}

interface Entry {
  windowStart: number;
  count: number;
  prevCount: number;
  windowMs: number;
  /** A 429 for this key was already logged in this window (no log floods). */
  logged: boolean;
}

export class MemoryRateLimitStore implements RateLimitStore {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly maxKeys = 50_000) {}

  get size(): number {
    return this.entries.size;
  }

  hit(key: string, windowMs: number, now: number): RateLimitHit {
    let e = this.entries.get(key);
    if (!e) {
      this.makeRoom(now);
      e = { windowStart: now - (now % windowMs), count: 0, prevCount: 0, windowMs, logged: false };
      this.entries.set(key, e);
    }
    const start = now - (now % windowMs);
    if (start !== e.windowStart) {
      e.prevCount = start - e.windowStart === windowMs ? e.count : 0;
      e.count = 0;
      e.windowStart = start;
      e.logged = false;
    }
    e.count++;
    const overlap = 1 - (now - start) / windowMs;
    return { count: e.prevCount * overlap + e.count, resetAt: start + windowMs };
  }

  /** Returns true the first time per window (used to log once per key). */
  markLogged(key: string): boolean {
    const e = this.entries.get(key);
    if (!e || e.logged) return false;
    e.logged = true;
    return true;
  }

  private makeRoom(now: number): void {
    if (this.entries.size < this.maxKeys) return;
    for (const [k, e] of this.entries) {
      if (now - e.windowStart >= 2 * e.windowMs) this.entries.delete(k);
    }
    if (this.entries.size < this.maxKeys) return;
    // Still full of live keys: evict the oldest tenth (Map keeps insertion order).
    let drop = Math.max(1, Math.floor(this.maxKeys / 10));
    for (const k of this.entries.keys()) {
      this.entries.delete(k);
      if (--drop === 0) break;
    }
  }
}

let store: RateLimitStore = new MemoryRateLimitStore();
let enabled = true;
let clock: () => number = () => Date.now();

/** Install a shared store (see module comment). Call once at startup. */
export function setRateLimitStore(next: RateLimitStore): void {
  store = next;
}

/** Test hooks. Never called by production code. */
export function __setRateLimitingEnabledForTests(on: boolean): void {
  enabled = on;
}
export function __resetRateLimitsForTests(opts: { now?: () => number; maxKeys?: number } = {}): MemoryRateLimitStore {
  const s = new MemoryRateLimitStore(opts.maxKeys);
  store = s;
  clock = opts.now ?? (() => Date.now());
  return s;
}

export interface RateLimitPolicy {
  /** Stable name, part of the key and of the 429 log line. */
  name: string;
  limit: number;
  windowMs: number;
  /** What to count by. `null` = skip this policy for the request. */
  key: (c: Context) => string | null;
}

/** Count by client IP (see client-ip.ts); unknown IPs share one bucket. */
export const byIp = (c: Context): string => {
  const ip = clientIp(c);
  return ip ? `ip:${ipKey(ip)}` : 'ip:unknown';
};

/**
 * Count by the calendar link in the path (`:file` = `<43 URL-safe characters>.ics`). The key is the first 16
 * characters of the token, held in memory only and never logged (the limiter logs the bucket kind, `link`).
 * A malformed name is not counted here: it never reaches the database anyway.
 */
export const byCalendarLink = (c: Context): string | null => {
  const file = c.req.param('file');
  return file && /^[A-Za-z0-9_-]{43}\.ics$/.test(file) ? `link:${file.slice(0, 16)}` : null;
};

/** Count by authenticated Keycloak subject (mount after authMiddleware). */
export const byUser = (c: Context): string | null => {
  const user = (c.get as (k: string) => { sub?: string } | undefined)('user');
  return user?.sub ? `sub:${user.sub}` : null;
};

/** Count by the e-mail of the authenticated token (mount after authMiddleware). */
export const byTokenEmail = (c: Context): string | null => {
  const user = (c.get as (k: string) => { email?: string } | undefined)('user');
  const email = user?.email?.trim().toLowerCase();
  return email ? `email:${email}` : null;
};

/**
 * Count by an e-mail address in the validated JSON body (`{ email }`), for
 * unauthenticated endpoints. Mount AFTER the body validator; the address is
 * normalised, so case/whitespace variants share one bucket. Whether the
 * account exists never influences the key (anti-enumeration).
 */
export const byBodyEmail = (c: Context): string | null => {
  const body = (c.req as unknown as { valid: (t: 'json') => { email?: unknown } }).valid('json');
  return typeof body?.email === 'string' ? `email:${body.email.trim().toLowerCase()}` : null;
};

/** Count by the trip in the path (`:tripId`); use it only after the caller's role on the trip was checked. */
export const byTripParam = (c: Context): string | null => {
  const id = c.req.param('tripId');
  return id && /^\d{1,10}$/.test(id) ? `trip:${id}` : null;
};

/** One shared bucket for the whole service (a global ceiling on mail sent). */
export const globalBucket = (): string => 'global';

export function rateLimitedResponse(c: Context, retryAfterS: number) {
  c.header('Cache-Control', 'no-store');
  return problem(c, 429, 'rate_limited', { retryAfter: retryAfterS });
}

/**
 * Check one or more policies; the first exceeded one answers 429 with
 * Retry-After. Every policy is counted even when an earlier one is exceeded,
 * so hammering one endpoint cannot keep another bucket fresh.
 */
export function rateLimit(...policies: RateLimitPolicy[]): MiddlewareHandler {
  return async (c, next) => {
    const limited = await checkRateLimit(c, ...policies);
    return limited ?? next();
  };
}

/**
 * The same check as the rateLimit middleware, for a handler that must count only after its own checks (for example a
 * per-trip bucket counted only for the trip's owner, so nobody else can use up the owner's quota). The 429 to return,
 * or null to go on.
 */
export async function checkRateLimit(c: Context, ...policies: RateLimitPolicy[]): Promise<Response | null> {
  if (!enabled) return null;
  const now = clock();
  let blocked: { policy: RateLimitPolicy; key: string; resetAt: number } | null = null;
  for (const policy of policies) {
    const k = policy.key(c);
    if (k === null) continue;
    const key = `${policy.name}|${k}`;
    let hit: RateLimitHit;
    try {
      hit = await store.hit(key, policy.windowMs, now);
    } catch (err) {
      // A broken shared store must not take the API down: fail open, loudly.
      log.error('ratelimit.store_error', { policy: policy.name, error: err });
      continue;
    }
    if (hit.count > policy.limit && !blocked) blocked = { policy, key, resetAt: hit.resetAt };
  }
  if (!blocked) return null;
  const retryAfter = Math.max(1, Math.ceil((blocked.resetAt - now) / 1000));
  if (!(store instanceof MemoryRateLimitStore) || store.markLogged(blocked.key)) {
    log.warn('ratelimit.exceeded', {
      request_id: (c.get as (k: string) => unknown)('requestId'),
      policy: blocked.policy.name,
      // Bucket kind only (ip/sub/global) — not the address or subject itself.
      bucket: blocked.key.split('|')[1]?.split(':')[0],
      retry_after_s: retryAfter,
    });
    // Same once-per-window moment as the log line, and no actor: a flood is not a person.
    recordEvent(c, 'ratelimit');
  }
  return rateLimitedResponse(c, retryAfter);
}

const MIN = 60_000;
const HOUR = 60 * MIN;

/**
 * Limits. Sized for one person planning a trip (a busy editing session is a
 * few hundred calls per hour) with headroom; abuse is what is far beyond.
 */
export const POLICIES = {
  apiPerIp: { name: 'api-ip', limit: 600, windowMs: MIN, key: byIp },
  healthPerIp: { name: 'health-ip', limit: 60, windowMs: MIN, key: byIp },
  publicPerIp: { name: 'public-ip', limit: 60, windowMs: MIN, key: byIp },
  otpRequestPerIp: { name: 'otp-request-ip', limit: 20, windowMs: HOUR, key: byIp },
  otpRequestPerUser: { name: 'otp-request-user', limit: 6, windowMs: 15 * MIN, key: byUser },
  otpVerifyPerIp: { name: 'otp-verify-ip', limit: 60, windowMs: 15 * MIN, key: byIp },
  otpVerifyPerUser: { name: 'otp-verify-user', limit: 15, windowMs: 15 * MIN, key: byUser },
  // Sign-up e-mail verification: the one flow that mails an UNVERIFIED address
  // (the token's), so it is capped per IP, per account and per address.
  emailVerifyRequestPerIp: { name: 'email-verify-request-ip', limit: 20, windowMs: HOUR, key: byIp },
  emailVerifyRequestPerUser: { name: 'email-verify-request-user', limit: 6, windowMs: 15 * MIN, key: byUser },
  emailVerifyRequestPerEmail: { name: 'email-verify-request-email', limit: 5, windowMs: HOUR, key: byTokenEmail },
  emailVerifyConfirmPerIp: { name: 'email-verify-confirm-ip', limit: 60, windowMs: 15 * MIN, key: byIp },
  emailVerifyConfirmPerUser: { name: 'email-verify-confirm-user', limit: 15, windowMs: 15 * MIN, key: byUser },
  // Account recovery (unauthenticated): per IP, per target address and a
  // global ceiling so the endpoint cannot be used to mail-bomb at scale.
  recoveryRequestPerIp: { name: 'recovery-request-ip', limit: 10, windowMs: HOUR, key: byIp },
  recoveryRequestPerEmail: { name: 'recovery-request-email', limit: 3, windowMs: HOUR, key: byBodyEmail },
  recoveryRequestGlobal: { name: 'recovery-request-global', limit: 300, windowMs: HOUR, key: globalBucket },
  recoveryConfirmPerIp: { name: 'recovery-confirm-ip', limit: 20, windowMs: 15 * MIN, key: byIp },
  recoveryConfirmPerEmail: { name: 'recovery-confirm-email', limit: 10, windowMs: 15 * MIN, key: byBodyEmail },
  recoveryConfirmGlobal: { name: 'recovery-confirm-global', limit: 300, windowMs: HOUR, key: globalBucket },
  // Signed-in password change (PWD-OTP-01): a rare action, so tight. The DB also caps codes
  // at 5/hour per user, and each code allows 5 guesses.
  passwordChangeRequestPerIp: { name: 'password-change-request-ip', limit: 20, windowMs: HOUR, key: byIp },
  passwordChangeRequestPerUser: { name: 'password-change-request-user', limit: 5, windowMs: HOUR, key: byUser },
  passwordChangeConfirmPerIp: { name: 'password-change-confirm-ip', limit: 20, windowMs: 15 * MIN, key: byIp },
  passwordChangeConfirmPerUser: { name: 'password-change-confirm-user', limit: 10, windowMs: 15 * MIN, key: byUser },
  // Account deletion and export (ACC-01): rare, irreversible or heavy. The global bucket turns a bug or a
  // compromised session store into a 429 alarm instead of a wipe-out; the sweeper does its own capping.
  accountDeletePerIp: { name: 'account-delete-ip', limit: 10, windowMs: HOUR, key: byIp },
  accountDeletePerUser: { name: 'account-delete-user', limit: 3, windowMs: HOUR, key: byUser },
  accountDeleteGlobal: { name: 'account-delete-global', limit: 20, windowMs: HOUR, key: globalBucket },
  // Deleting a passkey through the backend (ID-D05): a rare, security-relevant action that needs a fresh sign-in.
  passkeyDeletePerIp: { name: 'passkey-delete-ip', limit: 20, windowMs: HOUR, key: byIp },
  passkeyDeletePerUser: { name: 'passkey-delete-user', limit: 10, windowMs: HOUR, key: byUser },
  // Listing the passkeys through the backend (IDP-03 v2, PASSKEYS_FROM_BACKEND): one read per profile visit, each a call of
  // the service account to Keycloak's admin API, so bounded like a page view rather than a security action.
  passkeyListPerIp: { name: 'passkey-list-ip', limit: 300, windowMs: HOUR, key: byIp },
  passkeyListPerUser: { name: 'passkey-list-user', limit: 120, windowMs: HOUR, key: byUser },
  accountExportPerIp: { name: 'account-export-ip', limit: 20, windowMs: HOUR, key: byIp },
  accountExportPerUser: { name: 'account-export-user', limit: 5, windowMs: HOUR, key: byUser },
  tripCreatePerIp: { name: 'trip-create-ip', limit: 60, windowMs: HOUR, key: byIp },
  tripCreatePerUser: { name: 'trip-create-user', limit: 30, windowMs: HOUR, key: byUser },
  // Cover uploads (0033): a person picks a photo, maybe adjusts it a few times; 120 KB each at most.
  coverWritePerUser: { name: 'cover-write-user', limit: 40, windowMs: HOUR, key: byUser },
  // Budget writes (expenses, rates, base currency): a busy session adds a few dozen entries.
  budgetWritePerUser: { name: 'budget-write-user', limit: 300, windowMs: HOUR, key: byUser },
  // Calendar link (EXPORT-02): turning it on, resetting and turning it off are rare owner actions.
  calendarLinkWritePerUser: { name: 'calendar-link-write-user', limit: 30, windowMs: HOUR, key: byUser },
  // The public feed. Per IP is only a flood ceiling: Google fetches every subscriber's feed from a few shared
  // addresses, so it must stay well above one person's polling. Per link is the real bound on one feed.
  calendarFeedPerIp: { name: 'calendar-feed-ip', limit: 300, windowMs: MIN, key: byIp },
  calendarFeedPerLink: { name: 'calendar-feed-link', limit: 120, windowMs: HOUR, key: byCalendarLink },
  // A whole trip tree per call (AI import): far rarer than single trip creation.
  tripImportPerIp: { name: 'trip-import-ip', limit: 20, windowMs: HOUR, key: byIp },
  tripImportPerUser: { name: 'trip-import-user', limit: 10, windowMs: HOUR, key: byUser },
  // Collaborator invitations: counts ATTEMPTS (whether or not the address has an account), so the cap
  // cannot be used to tell registered addresses from unregistered ones.
  collabInvitePerIp: { name: 'collab-invite-ip', limit: 60, windowMs: HOUR, key: byIp },
  collabInvitePerUser: { name: 'collab-invite-user', limit: 30, windowMs: 24 * HOUR, key: byUser },
  // Invitations of one trip (docs/design/INVITATIONS.md): counted with checkRateLimit after the owner check, so only the
  // owner's own attempts fill it. Invite links: created by the owner, and joined by anybody signed in.
  collabInvitePerTrip: { name: 'collab-invite-trip', limit: 20, windowMs: 24 * HOUR, key: byTripParam },
  inviteLinkCreatePerUser: { name: 'invite-link-create-user', limit: 20, windowMs: 24 * HOUR, key: byUser },
  inviteLinkCreatePerTrip: { name: 'invite-link-create-trip', limit: 10, windowMs: 24 * HOUR, key: byTripParam },
  inviteLinkJoinPerIp: { name: 'invite-link-join-ip', limit: 30, windowMs: HOUR, key: byIp },
  inviteLinkJoinPerUser: { name: 'invite-link-join-user', limit: 20, windowMs: HOUR, key: byUser },
  geocodePerIp: { name: 'geocode-ip', limit: 30, windowMs: MIN, key: byIp },
  geocodePerUser: { name: 'geocode-user', limit: 20, windowMs: MIN, key: byUser },
  // Wikidata suggestions: a third-party upstream like Nominatim.
  placeLookupPerIp: { name: 'place-lookup-ip', limit: 30, windowMs: MIN, key: byIp },
  placeLookupPerUser: { name: 'place-lookup-user', limit: 20, windowMs: MIN, key: byUser },
  // Google News RSS searches for the trip city view (news and events): third-party like the lookups above.
  // Browser error reports (unauthenticated, so the whole table is bounded by these two): a page that fails
  // in a loop sends a handful, an attacker hits the per-IP cap first and the global ceiling second.
  clientErrorsPerIp: { name: 'client-errors-ip', limit: 10, windowMs: 15 * MIN, key: byIp },
  clientErrorsGlobal: { name: 'client-errors-global', limit: 120, windowMs: HOUR, key: globalBucket },
  // Field Web Vitals (routes/web-vitals.ts, off unless WEB_VITALS_BEACON_ENABLED): one sample per sampled page load, so a
  // person browsing sends a few; the global ceiling bounds the log lines per hour whatever the traffic.
  webVitalsPerIp: { name: 'web-vitals-ip', limit: 30, windowMs: 15 * MIN, key: byIp },
  webVitalsGlobal: { name: 'web-vitals-global', limit: 1200, windowMs: HOUR, key: globalBucket },
  cityFeedPerIp: { name: 'city-feed-ip', limit: 30, windowMs: MIN, key: byIp },
  cityFeedPerUser: { name: 'city-feed-user', limit: 20, windowMs: MIN, key: byUser },
  // The demo city pages' News and Events cards (anonymous, fixed cities, cached): two calls per page view.
  demoCityFeedPerIp: { name: 'demo-city-feed-ip', limit: 30, windowMs: MIN, key: byIp },
  // Planner agent (routes/agent.ts, off unless AI_AGENT_ENABLED): a run makes up to 8 model calls on the person's own key
  // and holds a request open for up to two minutes, so few per person; agent/records.ts adds a 24-hour cap from the audit table.
  agentRunPerIp: { name: 'agent-run-ip', limit: 30, windowMs: HOUR, key: byIp },
  agentRunPerUser: { name: 'agent-run-user', limit: 10, windowMs: 10 * MIN, key: byUser },
  agentAcceptPerUser: { name: 'agent-accept-user', limit: 60, windowMs: HOUR, key: byUser },
} satisfies Record<string, RateLimitPolicy>;
