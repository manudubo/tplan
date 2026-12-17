/**
 * Typed API client for the travel itinerary backend.
 *
 * All authenticated requests attach a Bearer token obtained from Keycloak.
 * Unauthenticated users can still access public trips via getPublicTrip().
 */

import { getToken, isAuthenticated, revalidateSession, expireSession, getAuthStatus } from '@/auth/keycloak';
import { showSessionEndedNotice, showSessionDoubtNotice } from '@/auth/authStatusUI';
import { clearTripCache } from '@/modules/tripCache';
import { clearCoverCache } from '@/modules/coverCache';
import { EMAIL_NOT_VERIFIED_EVENT } from '@/auth/emailEvent';
import { notifyTripsChanged } from '@/modules/tripsChanged';
import { reportApiFailure, reportApiStatus } from '@/modules/offlineBanner';
import { parseRetryAfter } from '@/modules/retryAfter';
import { resolveConfigUrl } from '@/config/configUrl';
import { isDpopEnabled } from '@/modules/dpopFlag';
import { locale } from '@/i18n/locale';
import type { TripDraft } from '@/types/aiDraft';

export { EMAIL_NOT_VERIFIED_EVENT };
import type { CollaboratorRole, TripRole } from '@/modules/collaboration';
import type {
  ApiTrip,
  ApiDestination,
  ApiDay,
  ApiActivity,
  ApiBankPlace,
  ApiHotel,
  ApiTransit,
  ApiUser,
} from '@/types';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const API_URL: string = resolveConfigUrl(
  (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:8787/api',
);

/**
 * Absolute URL of a backend endpoint (`path` relative to the API base, e.g. '/auth/otp-request').
 * Never fetch a root-relative '/api/...' path by hand: on GitHub Pages that hits Pages, not the
 * backend. A root-relative VITE_API_URL ("/api", same-origin hosting) is resolved against the
 * page's origin here, so this stays the one place that knows.
 */
export function apiUrl(path: string): string {
  return `${API_URL}${path}`;
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

interface RequestOptions {
  /** 'blob': the answer is a file (no JSON envelope), e.g. the account export. */
  parse?: 'json' | 'blob';
  method?: string;
  body?: unknown;
  auth?: boolean;
  /** Cancels the request (navigation away, timeout). */
  signal?: AbortSignal;
  /** The version of the row this write is based on, sent as `If-Match` (COLLAB-02); a stale one is a 409 `stale_trip`. */
  ifMatch?: number | undefined;
  /** `Idempotency-Key` of a create the change queue may send twice (WP-11): the second one creates nothing. */
  idempotencyKey?: string | undefined;
  /** A file sent as it is (the trip cover): its own type is the Content-Type, and `body` is not used. */
  rawBody?: Blob;
  /** Called with the row's new version when a successful write answers one in `ETag` (`"<n>"`, SV-04). */
  onVersion?: (version: number) => void;
  /**
   * The person's own model key for the planner agent (item 15), sent as `X-AI-Key` on this one request only. Never
   * stored, logged or put in a URL or body; only the agent's run endpoint reads it.
   */
  aiKey?: string;
}

/** The version in an `ETag` of `"<n>"` (weak or strong), or null for anything else (a cover's hash, none at all). */
export function versionFromEtag(etag: string | null | undefined): number | null {
  const m = /^\s*(?:W\/)?"(\d{1,9})"\s*$/.exec(etag ?? '');
  return m ? Number(m[1]) : null;
}

async function buildHeaders(auth: boolean, ifMatch?: number, idempotencyKey?: string, contentType = 'application/json'): Promise<HeadersInit> {
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    // The language the person is reading, so a mail the server sends on this request (a trip invitation, a "joined"
    // notice) is in it; without it the server fell back to the browser's Accept-Language, and an invitation sent from
    // the Spanish app went out in English (production, Dec 17 2026). Same header as authFlows.ts; CORS-safelisted.
    'Content-Language': locale(),
  };
  if (ifMatch !== undefined) headers['If-Match'] = `"${ifMatch}"`;
  if (idempotencyKey !== undefined) headers['Idempotency-Key'] = idempotencyKey;

  if (import.meta.env.DEV && auth) {
    console.debug(`[auth] buildHeaders: isAuthenticated=${isAuthenticated()}`);
  }

  if (auth && isAuthenticated()) {
    try {
      const token = await getToken();
      headers['Authorization'] = `Bearer ${token}`;
    } catch (err) {
      if (import.meta.env.DEV) console.warn('[auth] getToken threw:', err);
    }
  }

  return headers;
}

interface ApiEnvelope<T> {
  success: boolean;
  data?: T;
  error?: string;
  code?: string;
  message?: string;
}

/** One field problem from a 422 validation response. Shown by `code` and `params` (modules/serverIssues.ts, FP-15), never by `message`. */
export interface ApiValidationIssue {
  path: string;
  message: string;
  code?: string;
  params?: Record<string, unknown>;
}

/** The extension members of a 422 `trip_quota_exceeded` (backend/src/db/queries/trip-quotas.ts). */
export interface TripQuota {
  resource: 'destinations' | 'days' | 'activities';
  maximum: number;
}

/** The quota of an error body, only when both members are well formed (the body is not trusted). */
export function tripQuotaOf(body: { code?: unknown; resource?: unknown; maximum?: unknown } | null): TripQuota | null {
  if (body?.code !== 'trip_quota_exceeded') return null;
  const { resource, maximum } = body;
  if (resource !== 'destinations' && resource !== 'days' && resource !== 'activities') return null;
  if (typeof maximum !== 'number' || !Number.isInteger(maximum) || maximum < 1) return null;
  return { resource, maximum };
}

/** The extension members of a 409 `collaborator_limit` (backend/src/routes/trips.ts, limitProblem). */
export interface CollaboratorLimit {
  /** `trip_members`: this trip's people and pending invitations; `pending_invitations`: the owner's across all trips. */
  limit: 'trip_members' | 'pending_invitations';
  /** The ceiling; null from a server that does not send it yet. */
  maximum: number | null;
}

/** Which invitation ceiling a 409 names, only when `limit` is one of the two known values (the body is not trusted). */
export function collaboratorLimitOf(body: { code?: unknown; limit?: unknown; maximum?: unknown } | null): CollaboratorLimit | null {
  if (body?.code !== 'collaborator_limit') return null;
  const { limit, maximum } = body;
  if (limit !== 'trip_members' && limit !== 'pending_invitations') return null;
  const max = typeof maximum === 'number' && Number.isInteger(maximum) && maximum >= 1 ? maximum : null;
  return { limit, maximum: max };
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
    /** Field-level problems when the API rejected the body (422). */
    public readonly issues: ApiValidationIssue[] = [],
    /** Seconds the server asked to wait before trying again (the Retry-After header of a 429 or 503), or null. */
    public readonly retryAfterSec: number | null = null,
    /** A 422 `trip_quota_exceeded` (SV-03): which rows the trip is full of and its maximum, from the problem's own members. */
    public readonly quota: TripQuota | null = null,
    /** A 409 `collaborator_limit`: which invitation ceiling was reached and its number. */
    public readonly collaboratorLimit: CollaboratorLimit | null = null,
    /** The problem's `reason` member when it is a bare word (the planner agent's 502: `auth`, `rate_limit`...), or null. */
    public readonly reason: string | null = null,
    /**
     * A 403 `step_up_required` (roadmap 03): the Level of Authentication the server wants for this account, from the
     * problem's `acr_values` member when it is one digit ('1' password, '2' passkey), or null.
     */
    public readonly acrValues: string | null = null,
  ) {
    super(message ?? `API error ${status}`);
    this.name = 'ApiError';
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

/**
 * The revalidation shared by every 401 of one burst: concurrent 401s await the same refresh
 * instead of each starting their own. Cleared once it settles.
 */
let revalidating: Promise<boolean> | null = null;

/**
 * True once a request was rejected with 401 even after the session was revalidated and the
 * token renewed: the server refuses a token Keycloak says is good (audience/issuer
 * misconfiguration). From then on a 401 goes straight to the notice, with no further
 * revalidate-and-retry, until an authenticated request succeeds again.
 */
let rejectionPersists = false;

async function revalidate(): Promise<boolean> {
  try {
    return await revalidateSession(true);
  } catch {
    return false; // Keycloak unreachable: the session cannot be vouched for
  } finally {
    revalidating = null;
  }
}

function revalidateOnce(): Promise<boolean> {
  revalidating ??= revalidate();
  return revalidating;
}

/**
 * A 401 the retry could not fix: tell the user, offer Sign in, and stay on the page. Never
 * redirect on its own: a login that comes back to a 401 would loop. Sign in is the user's
 * click and returns to this page (return-to).
 */
function endSession(expire: boolean): never {
  clearTripCache(); // the offline trip copy belongs to a session that is over (OFFLINE-02)
  clearCoverCache(); // and so do the cover pictures kept on this device
  if (expire) {
    // The server refuses this session for good, so the page is a guest's from here on: the header and the bottom bar
    // stop saying "signed in" (D-06), and watchAuth shows the one notice.
    expireSession();
    showSessionEndedNotice();
  } else {
    // Keycloak could not even be asked (unreachable): that proves nothing about the session, which stays as it is, and
    // "your session ended" under a signed-in header would be a lie. Say it cannot be confirmed, and keep asking.
    showSessionDoubtNotice();
  }
  throw new ApiError(401, 'unauthorized', 'Session expired');
}

export async function request<T>(path: string, options: RequestOptions = {}, retried = false): Promise<T> {
  const { method = 'GET', body, auth = true, signal, parse = 'json' } = options;

  const headers = await buildHeaders(auth, options.ifMatch, options.idempotencyKey, options.rawBody?.type || undefined);
  if (options.aiKey !== undefined) (headers as Record<string, string>)['X-AI-Key'] = options.aiKey;
  // Roadmap ficha 04: a DPoP proof for the backend's log-only check, only with VITE_FEATURE_DPOP; never blocks the call.
  const bearer = /^Bearer (.+)$/.exec((headers as Record<string, string>)['Authorization'] ?? '')?.[1];
  if (bearer && isDpopEnabled()) {
    const proof = await import('@/auth/dpop').then((m) => m.dpopHeaderFor(method, apiUrl(path), bearer), () => null);
    if (proof) (headers as Record<string, string>)['DPoP'] = proof;
  }

  let response: Response;
  try {
    response = await fetch(apiUrl(path), {
      method,
      headers,
      body: options.rawBody ?? (body !== undefined ? JSON.stringify(body) : undefined),
      signal,
    });
  } catch (err) {
    reportApiFailure(err); // OFFLINE-01: feeds the "cannot reach the server" banner
    throw err;
  }
  // An error body is read once, here, so the offline banner can tell who failed (UX-01): a proxy page (the app is
  // away), our server's own envelope (it answered) or `upstream_unavailable` (a third-party service failed, not us).
  const failedEnvelope = !response.ok && response.status !== 401
    ? await response.json().catch(() => null) as
      | { success?: unknown; code?: string; error?: string; issues?: ApiValidationIssue[]; resource?: unknown; maximum?: unknown; limit?: unknown; reason?: unknown; acr_values?: unknown }
      | null
    : null;
  reportApiStatus(response.status, failedEnvelope);

  if (response.status === 401) {
    if (import.meta.env.DEV) {
      console.warn(`[auth] 401 on ${method} ${path} — isAuthenticated=${isAuthenticated()}`);
    }
    // A request that sent no credentials says nothing about the session.
    if (!auth) throw new ApiError(401, 'unauthorized', 'Unauthorized');
    // Ask Keycloak once whether the session lives (a refresh also renews the token), then
    // retry once with the new token. Still 401, or the session is gone: notice, no redirect.
    if (!retried && !rejectionPersists && (await revalidateOnce())) {
      return request<T>(path, options, true);
    }
    if (retried) rejectionPersists = true;
    // Keycloak vouched for the token (a refresh worked and the server still refused it) or the session is already
    // gone: end it here. A revalidation that failed without an answer (network) leaves the session alone.
    return endSession(retried || rejectionPersists || getAuthStatus() !== 'authenticated');
  }

  if (!response.ok) {
    if (response.status === 403 && failedEnvelope?.code === 'email_not_verified') {
      window.dispatchEvent(new Event(EMAIL_NOT_VERIFIED_EVENT));
    }
    throw new ApiError(
      response.status,
      failedEnvelope?.code ?? 'unknown',
      failedEnvelope?.error,
      Array.isArray(failedEnvelope?.issues) ? failedEnvelope.issues : [],
      parseRetryAfter(response.headers?.get('retry-after') ?? null),
      tripQuotaOf(failedEnvelope),
      collaboratorLimitOf(failedEnvelope),
      typeof failedEnvelope?.reason === 'string' && /^[a-z_]{1,40}$/.test(failedEnvelope.reason) ? failedEnvelope.reason : null,
      typeof failedEnvelope?.acr_values === 'string' && /^[1-9]$/.test(failedEnvelope.acr_values) ? failedEnvelope.acr_values : null,
    );
  }

  if (auth) rejectionPersists = false;

  // A successful write changes what the search index may hold.
  if (method !== 'GET') notifyTripsChanged();
  if (options.onVersion) {
    const version = versionFromEtag(response.headers?.get('etag'));
    if (version !== null) options.onVersion(version);
  }

  if (response.status === 204) {
    return undefined as unknown as T;
  }
  if (parse === 'blob') return (await response.blob()) as unknown as T;

  const envelope = await response.json() as ApiEnvelope<T>;
  if (!envelope.success) {
    throw new Error(envelope.error ?? 'API error');
  }

  return envelope.data as T;
}

// ---------------------------------------------------------------------------
// Trip endpoints
// ---------------------------------------------------------------------------

/** List all trips that belong to the authenticated user. */
export async function getMyTrips(): Promise<ApiTrip[]> {
  return request<ApiTrip[]>('/trips', { auth: true });
}

/** Get a single trip with all destinations, days, and activities. */
export async function getTrip(tripId: string): Promise<ApiTrip> {
  return request<ApiTrip>(`/trips/${tripId}`, { auth: true });
}

/** Create a new trip. */
export async function createTrip(
  data: Partial<Omit<ApiTrip, 'id' | 'user_id' | 'destinations'>>
): Promise<ApiTrip> {
  return request<ApiTrip>('/trips', { method: 'POST', body: data, auth: true });
}

/** What POST /trips/import answers: the new trip row plus what was written. */
export type ImportedTrip = ApiTrip & { counts: { destinations: number; days: number; activities: number } };

/**
 * Save a whole trip tree in one all-or-nothing call (AI-BYOK-01). `draft` is the body checked by
 * modules/ai/draft.ts; the server validates it again with the editor's own rules.
 */
export async function importTrip(draft: TripDraft): Promise<ImportedTrip> {
  return request<ImportedTrip>('/trips/import', { method: 'POST', body: draft, auth: true });
}

/** Update an existing trip. */
export async function updateTrip(
  tripId: string,
  data: Partial<Omit<ApiTrip, 'id' | 'user_id' | 'destinations' | 'version'>>,
  version?: number
): Promise<ApiTrip> {
  // SV-04: the trip's own facts are the owner's; If-Match is honoured when sent (409 stale_trip), never required.
  return request<ApiTrip>(`/trips/${tripId}`, { method: 'PATCH', body: data, auth: true, ifMatch: version });
}

// ---------------------------------------------------------------------------
// Trip cover picture (docs/design/ux-redesign-v3/02-cover-image.md)
// ---------------------------------------------------------------------------

/**
 * Store the picture the browser re-encoded (WebP or JPEG, about 100 KB) as the trip's cover. Rejects with ApiError:
 * 413 `cover_too_large` / `cover_quota_exceeded`, 415 or 422 for a file the server will not keep, 403 for a collaborator.
 */
export async function putTripCover(tripId: string, picture: Blob): Promise<{ cover_version: string }> {
  return request<{ cover_version: string }>(`/trips/${encodeURIComponent(tripId)}/cover`, { method: 'PUT', rawBody: picture, auth: true });
}

/** Remove the uploaded cover (the trip keeps any link it had before it was uploaded: none, an upload replaces it). */
export async function deleteTripCover(tripId: string): Promise<void> {
  return request<void>(`/trips/${encodeURIComponent(tripId)}/cover`, { method: 'DELETE', auth: true });
}

/** The cover picture of a trip the caller can open. `version` makes the URL name those exact bytes (immutable for the browser). */
export async function getTripCoverBlob(tripId: string, version: string): Promise<Blob> {
  return request<Blob>(`/trips/${encodeURIComponent(tripId)}/cover?v=${encodeURIComponent(version)}`, { auth: true, parse: 'blob' });
}

/** The cover of a public trip, no sign-in. Null when it is gone (404) or the network failed. */
export async function getPublicCoverBlob(slug: string, version: string): Promise<Blob | null> {
  try {
    const res = await fetch(apiUrl(`/public/trips/${encodeURIComponent(slug)}/cover?v=${encodeURIComponent(version)}`));
    return res.ok ? await res.blob() : null;
  } catch {
    return null;
  }
}

/**
 * Revoke the share link: the trip becomes private and gets a NEW public_slug, so the old link answers
 * 404 for good and sharing again produces a different one (F8). Returns the updated trip.
 */
export async function revokeTripShare(tripId: string): Promise<ApiTrip> {
  return request<ApiTrip>(`/trips/${tripId}/share/revoke`, { method: 'POST', auth: true });
}

/** Delete a trip. */
export async function deleteTrip(tripId: string, version?: number): Promise<void> {
  return request<void>(`/trips/${tripId}`, { method: 'DELETE', auth: true, ifMatch: version });
}

// ---------------------------------------------------------------------------
// Account: export and deletion (ACC-01)
// ---------------------------------------------------------------------------

/** The caller's own data as one JSON file (GET /users/me/export). */
export async function exportMyData(): Promise<Blob> {
  return request<Blob>('/users/me/export', { auth: true, parse: 'blob' });
}

/**
 * Delete the caller's account (DELETE /users/me). Needs a sign-in no older than 5 minutes (else 403
 * `reauth_required`) and the typed e-mail. 'deleting' = accepted, the last part is finished by the server.
 */
export async function deleteMyAccount(confirm: string): Promise<{ state: 'deleted' | 'deleting' }> {
  return request<{ state: 'deleted' | 'deleting' }>('/users/me', { method: 'DELETE', body: { confirm }, auth: true });
}

/** One passkey as GET /users/me/passkeys answers it (backend/src/auth/keycloak-admin.ts, KeycloakPasskey). */
export interface ApiPasskey {
  id: string;
  type: string;
  userLabel: string | null;
  createdDate: number | null;
}

/**
 * The caller's passkeys read by the backend (GET /users/me/passkeys, IDP-03 v2), or null when this backend does not
 * serve that list (404: PASSKEYS_FROM_BACKEND is off) and the page reads Keycloak's Account REST API instead. Any other
 * failure throws, like the Keycloak read it replaces.
 */
export async function listMyPasskeys(): Promise<ApiPasskey[] | null> {
  try {
    const list = await request<ApiPasskey[]>('/users/me/passkeys', { auth: true });
    return Array.isArray(list) ? list : [];
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

/** GET /users/me/passkeys/ids (roadmap 02): what the Signal API's accepted list needs. */
export interface ApiPasskeyIds {
  userId: string;
  credentialIds: string[];
  complete: boolean;
}

/**
 * The account's WebAuthn user handle and credential ids for `signalAllAcceptedCredentials` (roadmap 02), or null when
 * this backend does not serve them (404: PASSKEYS_FROM_BACKEND off) or the answer is not the expected shape. Any other
 * failure throws; the caller (passkeySignal, never awaited by the page) swallows it.
 */
export async function listMyPasskeyIds(): Promise<ApiPasskeyIds | null> {
  try {
    const body = await request<ApiPasskeyIds>('/users/me/passkeys/ids', { auth: true });
    const ok = body && typeof body.userId === 'string' && Array.isArray(body.credentialIds)
      && body.credentialIds.every((id) => typeof id === 'string') && typeof body.complete === 'boolean';
    return ok ? body : null;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

/**
 * Delete one of the caller's passkeys (DELETE /users/me/passkeys/:id, ID-D05). Needs a sign-in no older than 5
 * minutes (403 `reauth_required`); 409 `last_passkey` when it is the only one of an account without a password;
 * 409 `passkey_busy`; 404 `passkey_not_found`; 503 when the server cannot reach the sign-in service.
 */
export async function deleteMyPasskey(credentialId: string): Promise<{ remaining: number; credentialId?: string }> {
  return request<{ remaining: number; credentialId?: string }>(`/users/me/passkeys/${encodeURIComponent(credentialId)}`, { method: 'DELETE', auth: true });
}

// ---------------------------------------------------------------------------
// Destination endpoints
// ---------------------------------------------------------------------------

/**
 * FP-03: a create the editor may send again after a lost answer carries the `Idempotency-Key` it made when the change
 * was queued, so the server creates the row once however many times it arrives.
 */
export interface CreateOptions {
  idempotencyKey?: string | undefined;
}

/** Add a destination to a trip. */
export async function createDestination(
  tripId: string,
  data: Partial<Omit<ApiDestination, 'id' | 'trip_id' | 'hotel' | 'days'>>,
  options: CreateOptions = {},
): Promise<ApiDestination> {
  return request<ApiDestination>(`/trips/${tripId}/destinations`, {
    method: 'POST',
    body: data,
    auth: true,
    idempotencyKey: options.idempotencyKey,
  });
}

/** Update a destination. */
export async function updateDestination(
  tripId: string,
  destId: string,
  data: Partial<Omit<ApiDestination, 'id' | 'trip_id' | 'hotel' | 'days' | 'version'>>,
  version?: number,
): Promise<ApiDestination> {
  return request<ApiDestination>(`/trips/${tripId}/destinations/${destId}`, {
    method: 'PATCH',
    body: data,
    auth: true,
    ifMatch: version,
  });
}

/** Delete a destination. */
export async function deleteDestination(tripId: string, destId: string, version?: number): Promise<void> {
  return request<void>(`/trips/${tripId}/destinations/${destId}`, {
    method: 'DELETE',
    auth: true,
    ifMatch: version,
  });
}

// ---------------------------------------------------------------------------
// Day endpoints
// ---------------------------------------------------------------------------

/** Add a day to a destination. */
export async function createDay(
  tripId: string,
  destId: string,
  data: Partial<Omit<ApiDay, 'id' | 'activities'>>,
  options: CreateOptions = {},
): Promise<ApiDay> {
  return request<ApiDay>(`/trips/${tripId}/destinations/${destId}/days`, {
    method: 'POST',
    body: data,
    auth: true,
    idempotencyKey: options.idempotencyKey,
  });
}

/** Update a day. */
export async function updateDay(
  tripId: string,
  destId: string,
  dayId: string,
  data: Partial<Omit<ApiDay, 'id' | 'activities' | 'version'>>,
  version?: number,
): Promise<ApiDay> {
  return request<ApiDay>(
    `/trips/${tripId}/destinations/${destId}/days/${dayId}`,
    { method: 'PATCH', body: data, auth: true, ifMatch: version }
  );
}

/** Delete a day (cascades to activities). */
export async function deleteDay(
  tripId: string,
  destId: string,
  dayId: string,
  version?: number,
): Promise<void> {
  return request<void>(
    `/trips/${tripId}/destinations/${destId}/days/${dayId}`,
    { method: 'DELETE', auth: true, ifMatch: version }
  );
}

// ---------------------------------------------------------------------------
// Hotel endpoints
// ---------------------------------------------------------------------------

/**
 * Get the hotel for a destination, or null if it has none.
 * The backend answers 404 code=hotel_not_found when there is no hotel,
 * which maps to null; any other 404 (destination gone/foreign) and
 * any other error still throws.
 */
export async function getHotel(tripId: string, destId: string): Promise<ApiHotel | null> {
  try {
    return await request<ApiHotel>(
      `/trips/${tripId}/destinations/${destId}/hotel`,
      { auth: true }
    );
  } catch (err) {
    // Only "this destination has no hotel" is an empty result. Any other 404
    // (destination or trip gone, or not the user's: SEC-22) is an error.
    if (err instanceof ApiError && err.status === 404 && err.code === 'hotel_not_found') return null;
    throw err;
  }
}

/** Create or replace the hotel for a destination. */
export async function upsertHotel(
  tripId: string,
  destId: string,
  data: Partial<Omit<ApiHotel, 'id' | 'version'>>,
  version?: number,
): Promise<ApiHotel> {
  return request<ApiHotel>(
    `/trips/${tripId}/destinations/${destId}/hotel`,
    { method: 'PUT', body: data, auth: true, ifMatch: version }
  );
}

/** Delete the hotel for a destination. */
export async function deleteHotel(tripId: string, destId: string, version?: number): Promise<void> {
  return request<void>(
    `/trips/${tripId}/destinations/${destId}/hotel`,
    { method: 'DELETE', auth: true, ifMatch: version }
  );
}

// ---------------------------------------------------------------------------
// Transit endpoints (legs between two stops of a trip)
// ---------------------------------------------------------------------------

/** Body of a leg: stops by server id, times as local `YYYY-MM-DDTHH:MM`. */
export type TransitBody = Partial<
  Omit<ApiTransit, 'id' | 'trip_id' | 'from_destination_id' | 'to_destination_id'>
> & { from_destination_id?: number; to_destination_id?: number };

/** Add a leg between two stops of a trip. */
export async function createTransit(tripId: string, data: TransitBody): Promise<ApiTransit> {
  return request<ApiTransit>(`/trips/${tripId}/transits`, { method: 'POST', body: data, auth: true });
}

/** Update a leg. */
export async function updateTransit(tripId: string, transitId: string, data: TransitBody, version?: number): Promise<ApiTransit> {
  return request<ApiTransit>(`/trips/${tripId}/transits/${transitId}`, { method: 'PATCH', body: data, auth: true, ifMatch: version });
}

/** Delete a leg. */
export async function deleteTransit(tripId: string, transitId: string, version?: number): Promise<void> {
  return request<void>(`/trips/${tripId}/transits/${transitId}`, { method: 'DELETE', auth: true, ifMatch: version });
}

// ---------------------------------------------------------------------------
// Activity endpoints
// ---------------------------------------------------------------------------

/** Add an activity to a day. */
export async function createActivity(
  tripId: string,
  destId: string,
  dayId: string,
  data: Partial<Omit<ApiActivity, 'id'>>,
  options: CreateOptions = {},
): Promise<ApiActivity> {
  return request<ApiActivity>(
    `/trips/${tripId}/destinations/${destId}/days/${dayId}/activities`,
    { method: 'POST', body: data, auth: true, idempotencyKey: options.idempotencyKey }
  );
}

/** Update an activity. */
export async function updateActivity(
  tripId: string,
  destId: string,
  dayId: string,
  actId: string,
  data: Partial<Omit<ApiActivity, 'id' | 'version'>>,
  version?: number,
): Promise<ApiActivity> {
  return request<ApiActivity>(
    `/trips/${tripId}/destinations/${destId}/days/${dayId}/activities/${actId}`,
    { method: 'PATCH', body: data, auth: true, ifMatch: version }
  );
}

/** Delete an activity. */
export async function deleteActivity(
  tripId: string,
  destId: string,
  dayId: string,
  actId: string,
  version?: number,
): Promise<void> {
  return request<void>(
    `/trips/${tripId}/destinations/${destId}/days/${dayId}/activities/${actId}`,
    { method: 'DELETE', auth: true, ifMatch: version }
  );
}

/**
 * Reorder activities within a day. `orderedIds` must list every activity of
 * the day. Resolves with the updated rows (new order_index) in that order.
 * Uses POST (not PATCH) — backend endpoint is tripsRoute.post('.../reorder').
 */
export async function reorderActivities(
  tripId: string,
  destId: string,
  dayId: string,
  orderedIds: number[],
  /** The day's `order_version` the order was based on (SV-04): required by the server once the trip has an editor. */
  orderVersion?: number,
  /** Called with the day's new `order_version` (the answer's ETag). */
  onVersion?: (version: number) => void
): Promise<ApiActivity[]> {
  return request<ApiActivity[]>(
    `/trips/${tripId}/destinations/${destId}/days/${dayId}/activities/reorder`,
    { method: 'POST', body: { ordered_ids: orderedIds }, auth: true, ifMatch: orderVersion, onVersion }
  );
}

export interface MoveActivityResult {
  activity: ApiActivity;
  target: ApiActivity[];
  source: ApiActivity[];
}

/**
 * Move an activity to another day of the same trip (`index` 0-based, omitted =
 * last). The server renumbers both days in one transaction. 404 when the
 * activity or the target day is gone or not the caller's; 422 when the target
 * is the activity's own day.
 */
export async function moveActivityToDay(
  tripId: string,
  destId: string,
  dayId: string,
  actId: string,
  targetDayId: number,
  index?: number
): Promise<MoveActivityResult> {
  return request<MoveActivityResult>(
    `/trips/${tripId}/destinations/${destId}/days/${dayId}/activities/${actId}/move`,
    { method: 'POST', body: { target_day_id: targetDayId, ...(index === undefined ? {} : { index }) }, auth: true }
  );
}

// ---------------------------------------------------------------------------
// Place bank: ideas of the trip without a day (migration 0039, docs/design/PLACE-BANK.md)
// ---------------------------------------------------------------------------

/** Save an idea in the trip's bank (owner and editor). `Idempotency-Key` makes a resend after a lost answer safe. */
export async function createBankPlace(
  tripId: string,
  data: { name: string; lat?: number | null; lng?: number | null; notes?: string | null; maps_url?: string | null; destination_id?: number | null },
  options: CreateOptions = {},
): Promise<ApiBankPlace> {
  return request<ApiBankPlace>(`/trips/${tripId}/bank`, { method: 'POST', body: data, auth: true, idempotencyKey: options.idempotencyKey });
}

/** Edit an idea (name, notes, city, place); `version` goes as If-Match (required when the trip has two writers). */
export async function updateBankPlace(
  tripId: string,
  bankId: string,
  data: { name?: string; lat?: number | null; lng?: number | null; notes?: string | null; maps_url?: string | null; destination_id?: number | null },
  version?: number,
): Promise<ApiBankPlace> {
  return request<ApiBankPlace>(`/trips/${tripId}/bank/${bankId}`, { method: 'PATCH', body: data, auth: true, ifMatch: version });
}

/**
 * Give a place of a day back to the bank (0043): the place leaves its day and the answer is the new idea of its city.
 * `version` (the place's) goes as If-Match; the Idempotency-Key replays the first answer if the request is sent again.
 */
export async function unscheduleActivity(
  tripId: string,
  destId: string,
  dayId: string,
  actId: string,
  options: { version?: number; idempotencyKey?: string } = {},
): Promise<ApiBankPlace> {
  return request<ApiBankPlace>(`/trips/${tripId}/destinations/${destId}/days/${dayId}/activities/${actId}/to-bank`, {
    method: 'POST',
    auth: true,
    ifMatch: options.version,
    idempotencyKey: options.idempotencyKey,
  });
}

/** Remove an idea; `version` goes as If-Match (required when the trip has two writers). */
export async function deleteBankPlace(tripId: string, bankId: string, version?: number): Promise<void> {
  return request<void>(`/trips/${tripId}/bank/${bankId}`, { method: 'DELETE', auth: true, ifMatch: version });
}

/**
 * Give an idea a day: the idea leaves the bank and the answer is the new place of `dayId` (appended, or at `index`).
 * `version` goes as If-Match; the Idempotency-Key replays the first answer if the request is sent again.
 */
export async function scheduleBankPlace(
  tripId: string,
  bankId: string,
  dayId: number,
  options: { version?: number; index?: number; idempotencyKey?: string } = {},
): Promise<ApiActivity> {
  return request<ApiActivity>(`/trips/${tripId}/bank/${bankId}/schedule`, {
    method: 'POST',
    body: { day_id: dayId, ...(options.index === undefined ? {} : { index: options.index }) },
    auth: true,
    ifMatch: options.version,
    idempotencyKey: options.idempotencyKey,
  });
}

// ---------------------------------------------------------------------------
// Public trip endpoint (no auth required)
// ---------------------------------------------------------------------------

/** Fetch a public trip without authentication. */
export async function getPublicTrip(slug: string): Promise<ApiTrip> {
  return request<ApiTrip>(`/public/trips/${slug}`, { auth: false });
}

// ---------------------------------------------------------------------------
// Collaborators (COLLAB-01)
// ---------------------------------------------------------------------------

/** A trip someone else owns that the caller collaborates on. `role` is the caller's. */
export type ApiSharedTrip = ApiTrip & { role: CollaboratorRole; owner_name: string };

export interface ApiInvitation {
  id: number;
  trip_id: number;
  trip_name: string;
  role: CollaboratorRole;
  /** Display name of the person who owns the trip and invited you. */
  invited_by_name: string;
  created_at: string;
  /** Until when you can answer it (COLLAB-02); older backends omit it. */
  expires_at?: string | null;
}

/** The owner's view of one collaborator (e-mail included) or, for a member, name and role only. */
export interface ApiCollaborator {
  id?: number;
  name: string;
  email?: string;
  role: CollaboratorRole;
  status?: 'pending' | 'accepted';
  /** A pending invitation whose time ran out (COLLAB-02): shown as Expired, with Resend. */
  expired?: boolean;
  expires_at?: string | null;
}

/** The open ownership offer on a trip, as the owner sees it (COLLAB-02). */
export interface ApiTransfer {
  to_name: string;
  /** The collaborator row of the person it was offered to. */
  collaborator_id: number | null;
  expires_at: string;
  expired: boolean;
}

export interface ApiCollaboratorList {
  role: TripRole;
  owner_name: string | undefined;
  collaborators: ApiCollaborator[];
  /** Owner only: the open offer to hand the trip over, or null. */
  transfer?: ApiTransfer | null;
}

/** An ownership offer waiting for the caller. */
export interface ApiIncomingTransfer {
  trip_id: number;
  trip_name: string;
  from_name: string;
  expires_at: string;
}

/** Trips shared with the caller (accepted invitations). Distinct from getMyTrips(). */
export async function getSharedTrips(): Promise<ApiSharedTrip[]> {
  return request<ApiSharedTrip[]>('/trips/shared', { auth: true });
}

export async function getInvitations(): Promise<ApiInvitation[]> {
  return request<ApiInvitation[]>('/trips/invitations', { auth: true });
}

export async function answerInvitation(id: number, answer: 'accept' | 'decline'): Promise<void> {
  await request<unknown>(`/trips/invitations/${id}/${answer}`, { method: 'POST', auth: true });
}

/** The invitee's "stop inviting me" switches (COLLAB-02). `owners[].id` is the block's own id (what unblock sends). */
export interface ApiInvitationSettings {
  block_all: boolean;
  /** Whether invitation e-mails reach the caller (COLLAB-02). Older backends omit it: treated as on. */
  email_notifications?: boolean;
  owners: { id: number; name: string; created_at: string }[];
}

export async function getInvitationSettings(): Promise<ApiInvitationSettings> {
  return request<ApiInvitationSettings>('/trips/invitations/settings', { auth: true });
}

export async function setBlockAllInvitations(blockAll: boolean): Promise<ApiInvitationSettings> {
  return request<ApiInvitationSettings>('/trips/invitations/settings', { method: 'PUT', body: { block_all: blockAll }, auth: true });
}

/** Turn the invitation e-mails (to you when invited, and about an acceptance) on or off. */
export async function setInvitationEmails(on: boolean): Promise<ApiInvitationSettings> {
  return request<ApiInvitationSettings>('/trips/invitations/settings', { method: 'PUT', body: { email_notifications: on }, auth: true });
}

/** Decline an invitation and stop its owner from inviting you again. */
export async function blockInviter(invitationId: number): Promise<void> {
  await request<unknown>(`/trips/invitations/${invitationId}/block`, { method: 'POST', auth: true });
}

export async function unblockOwner(blockId: number): Promise<void> {
  await request<unknown>(`/trips/invitations/blocks/${blockId}`, { method: 'DELETE', auth: true });
}

export async function getIncomingTransfers(): Promise<ApiIncomingTransfer[]> {
  return request<ApiIncomingTransfer[]>('/trips/transfers', { auth: true });
}

export async function answerTransfer(tripId: number, answer: 'accept' | 'decline'): Promise<void> {
  await request<unknown>(`/trips/transfers/${tripId}/${answer}`, { method: 'POST', auth: true });
}

/** Owner: offer the trip to an accepted member (their collaborator row). Nothing changes hands until they accept. */
export async function offerTransfer(tripId: string, collaboratorId: number): Promise<void> {
  await request<unknown>(`/trips/${tripId}/transfer`, { method: 'POST', body: { collaborator_id: collaboratorId }, auth: true });
}

export async function cancelTransfer(tripId: string): Promise<void> {
  await request<unknown>(`/trips/${tripId}/transfer`, { method: 'DELETE', auth: true });
}

export async function getCollaborators(tripId: string): Promise<ApiCollaboratorList> {
  return request<ApiCollaboratorList>(`/trips/${tripId}/collaborators`, { auth: true });
}

/**
 * What the server says about an invitation (docs/design/INVITATIONS.md): `notice` is 'email' when this server e-mails the
 * invited address (its INVITE_EMAIL_ENABLED switch), 'none' otherwise. It depends on the server only, never on the address.
 */
export interface InviteAnswer {
  notice: 'email' | 'none';
}

/** Always resolves the same way for any address: the server never says whether an account exists. */
export async function inviteCollaborator(tripId: string, email: string, role: CollaboratorRole): Promise<InviteAnswer> {
  const data = await request<Partial<InviteAnswer> | undefined>(`/trips/${tripId}/collaborators`, { method: 'POST', body: { email, role }, auth: true });
  // An older server answers no data: it never e-mailed an address without an account.
  return { notice: data?.notice === 'email' ? 'email' : 'none' };
}

export async function updateCollaboratorRole(tripId: string, collaboratorId: number, role: CollaboratorRole): Promise<void> {
  await request<unknown>(`/trips/${tripId}/collaborators/${collaboratorId}`, { method: 'PATCH', body: { role }, auth: true });
}

/** Give a pending (usually expired) invitation a new expiry; role and person are unchanged. */
export async function resendInvitation(tripId: string, collaboratorId: number): Promise<void> {
  await request<unknown>(`/trips/${tripId}/collaborators/${collaboratorId}/resend`, { method: 'POST', auth: true });
}

export async function removeCollaborator(tripId: string, collaboratorId: number): Promise<void> {
  await request<unknown>(`/trips/${tripId}/collaborators/${collaboratorId}`, { method: 'DELETE', auth: true });
}

export async function leaveTrip(tripId: string): Promise<void> {
  await request<unknown>(`/trips/${tripId}/membership`, { method: 'DELETE', auth: true });
}

// Invite links (docs/design/INVITATIONS.md, migration 0040): the owner's alone; whoever holds one joins with its role.

export type InviteLinkRole = 'editor' | 'viewer';

/** A live invite link as the owner's list shows it: never its token, which the server keeps only as a hash. */
export interface InviteLink {
  id: number;
  role: InviteLinkRole;
  /** null: no limit. */
  max_uses: number | null;
  uses: number;
  created_at: string;
  expires_at: string;
}

/** A link just made: the only answer that carries the token. */
export interface NewInviteLink extends InviteLink {
  token: string;
}

export async function listInviteLinks(tripId: string): Promise<InviteLink[]> {
  return request<InviteLink[]>(`/trips/${tripId}/invite-links`, { auth: true });
}

export async function createInviteLink(tripId: string, role: InviteLinkRole): Promise<NewInviteLink> {
  return request<NewInviteLink>(`/trips/${tripId}/invite-links`, { method: 'POST', body: { role }, auth: true });
}

export async function revokeInviteLink(tripId: string, linkId: number): Promise<void> {
  await request<unknown>(`/trips/${tripId}/invite-links/${linkId}`, { method: 'DELETE', auth: true });
}

export interface JoinAnswer {
  trip_id: number;
  role: 'owner' | 'editor' | 'viewer';
  /** false: the caller was already on the trip (their role did not change). */
  joined: boolean;
}

/** Join with the token of an invite link. 410 `invite_link_gone` carries `reason` (expired, revoked, used_up). */
export async function joinWithInviteLink(token: string): Promise<JoinAnswer> {
  return request<JoinAnswer>('/trips/invitations/link', { method: 'POST', body: { token }, auth: true });
}

// ---------------------------------------------------------------------------
// User endpoints
// ---------------------------------------------------------------------------

/**
 * Get the authenticated user's app-DB profile (authoritative for app-owned
 * fields: id, avatar_url, preferences). For synchronous identity/display data
 * straight from the JWT use getUserInfo() — see its JSDoc for which to use when.
 */
export async function getMe(): Promise<ApiUser> {
  return request<ApiUser>('/users/me', { auth: true });
}

/** Update the authenticated user's profile. */
export async function updateMe(
  data: Partial<Omit<ApiUser, 'id' | 'keycloak_id'>>
): Promise<ApiUser> {
  return request<ApiUser>('/users/me', { method: 'PATCH', body: data, auth: true });
}

// ---------------------------------------------------------------------------
// City feed (news and events headlines)
// ---------------------------------------------------------------------------

/** Raw answer of GET /city-feed (validated by modules/cityFeed.ts before it is shown). */
export interface CityFeedResponse {
  kind: 'news' | 'events';
  items: unknown;
}

/** Headlines for a trip city (Google News RSS through the backend). */
export async function getCityFeed(
  kind: 'news' | 'events',
  params: { city: string; country?: string; lang?: string },
  signal?: AbortSignal,
): Promise<CityFeedResponse> {
  const qs = new URLSearchParams({ kind, city: params.city });
  if (params.country) qs.set('country', params.country);
  if (params.lang) qs.set('lang', params.lang);
  return request<CityFeedResponse>(`/city-feed?${qs}`, { auth: true, signal });
}

// ---------------------------------------------------------------------------
// Planner agent (item 15, behind AI_AGENT_ENABLED on the server, off). The trip editor's review sheet calls these
// (pages/trip-edit/agent/), and shows its entry point only when getAgentStatus answers (docs/design/agente-planner.md).
// ---------------------------------------------------------------------------

export type AgentProviderId = 'gemini' | 'openai' | 'openrouter';

/** One change of a proposal, as the server validated it (docs/design/agente-planner.md). */
export type AgentProposedOp =
  | { op: 'add_place'; dayId: number; name: string; time: string | null; notes: string | null; index?: number }
  | { op: 'update_place'; placeId: number; ifMatch: number; patch: { name?: string; time?: string | null; notes?: string | null; isOptional?: boolean } }
  | { op: 'remove_place'; placeId: number; ifMatch: number }
  | { op: 'move_place'; placeId: number; ifMatch: number; targetDayId: number; index?: number };

export interface AgentProposal {
  id: number;
  trip_id: number;
  /** A pending proposal past expires_at can no longer be accepted (409 proposal_expired). */
  status: 'pending' | 'accepted' | 'stale';
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  rationales: string[];
  ops: AgentProposedOp[];
}

export interface AgentRun {
  id: number;
  trip_id: number;
  provider: AgentProviderId;
  model: string;
  status: string;
  steps: number;
  final: string | null;
  calls: { name: string; kind: string; outcome: string }[];
}

/** What GET /agent/status answers while the server's agent is on. Off, the call rejects with ApiError 404. */
export interface AgentStatus {
  available: true;
  providers: AgentProviderId[];
  max_request_chars: number;
}

/** Whether the server runs the planner agent: resolves while it is on, rejects with ApiError 404 while it is off. */
export async function getAgentStatus(signal?: AbortSignal): Promise<AgentStatus> {
  return request('/agent/status', { auth: true, signal });
}

/**
 * Ask the planner agent for a proposal on a trip, with the person's own key (sent as X-AI-Key on this request only;
 * never queued for later). The agent only reads the trip and proposes; nothing changes until acceptAgentProposal.
 * Rejects with ApiError: 404 while the server's flag is off, 400 ai_key_required, 429, 502 ai_provider_error.
 */
export async function runPlannerAgent(
  tripId: string | number,
  input: { provider: AgentProviderId; model?: string; request: string },
  apiKey: string,
  signal?: AbortSignal,
): Promise<{ run: AgentRun; proposal: AgentProposal | null }> {
  return request(`/agent/trips/${encodeURIComponent(String(tripId))}/runs`, { method: 'POST', body: input, auth: true, aiKey: apiKey, signal });
}

/**
 * Apply one of the caller's proposals through the server's ordinary writes, all or nothing. Rejects with ApiError:
 * 409 stale_trip (or 412 under API_STATUS_V2) when the trip moved since, 409 proposal_not_pending/proposal_expired,
 * 403 without write access, 422 trip_quota_exceeded.
 */
export async function acceptAgentProposal(
  proposalId: number,
): Promise<{ proposal: { id: number; status: 'accepted' }; applied: { op: AgentProposedOp['op']; placeId: number }[] }> {
  return request(`/agent/proposals/${encodeURIComponent(String(proposalId))}/accept`, { method: 'POST', auth: true });
}
