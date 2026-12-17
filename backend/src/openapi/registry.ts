/**
 * The public API, route by route, for the OpenAPI document (BE-08, docs/api/README.md).
 *
 * Request bodies are the zod schemas the routes already validate with, so the document cannot say one thing while
 * the validator does another. Every error answer is a problem (http/problem.ts); each entry lists only the codes of
 * its own, the generator adds the ones every route shares (rate limit, auth, ids, If-Match, Idempotency-Key).
 *
 * Success bodies (ficha 08) are the zod schemas of validation/responses.ts: `response` names the JSON body of every
 * success of the route, and a success may name its own `body`. The route tests check each real answer against them
 * (test-utils/response-contract.ts), so the document cannot promise a field the route does not send.
 *
 * A route mounted in the app must be here or in EXCLUDED: openapi.test.ts fails otherwise, when one of its JSON
 * successes has no schema (response-coverage.test.ts), and when docs/api/openapi.json was not regenerated
 * (`npm run openapi --workspace=backend`).
 */
import { z, type ZodTypeAny } from 'zod';
import {
  AccountDeleteSchema,
  CreateActivitySchema,
  CreateDaySchema,
  CreateDestinationSchema,
  CreateTransitSchema,
  CreateTripSchema,
  InvitationSettingsSchema,
  InviteCollaboratorSchema,
  MoveActivitySchema,
  CreateBankPlaceSchema,
  UpdateBankPlaceSchema,
  ScheduleBankPlaceSchema,
  OtpVerifySchema,
  PasswordChangeConfirmSchema,
  ProposeTransferSchema,
  CreateInviteLinkSchema,
  JoinInviteLinkSchema,
  RecoveryConfirmSchema,
  RecoveryRequestSchema,
  ReorderActivitiesSchema,
  UpdateActivitySchema,
  UpdateCollaboratorSchema,
  UpdateDaySchema,
  UpdateDestinationSchema,
  UpdateTransitSchema,
  UpdateTripSchema,
  UpdateUserSchema,
  UpsertHotelSchema,
} from '../validation/schemas';
import { CreateExpenseSchema, SetBaseCurrencySchema, SetRateSchema, UpdateExpenseSchema } from '../validation/budget';
import { ImportTripSchema } from '../validation/import';
import { ClientErrorSchema } from '../routes/client-errors';
import { WebVitalsSchema } from '../routes/web-vitals';
import { AgentRunRequestSchema } from '../agent/http-schemas';
import * as R from '../validation/responses';

/**
 * required: a lone owner may write without it, anyone else gets 428 (routes/preconditions.ts). optional: checked when
 * sent, the version does not move (a move). honoured: checked when sent, never required, the write bumps the version
 * (rows only the owner writes: the trip, the budget, an expense; SV-04).
 */
export type IfMatchPolicy = 'required' | 'optional' | 'honoured';

export type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';

/** bearer: a Keycloak access token. none: no credential. feed_token: the secret in the path is the credential. */
export type Auth = 'bearer' | 'none' | 'feed_token';

/**
 * What a success carries. json: a JSON body, described by the route's `response` (or the success's `body`).
 * download: a JSON file as an attachment, described the same way. The others carry no JSON.
 */
export type SuccessKind = 'json' | 'empty' | 'calendar' | 'image' | 'download';

/**
 * BE-08 (docs/api/status-codes-transition.md): an answer that only one side of API_STATUS_V2 gives. off: only while the
 * flag is off (phase C deletes it). on: only with the flag on (phase C keeps it as the only one).
 */
export type StatusV2Side = 'off' | 'on';

export interface SuccessDoc {
  status: 200 | 201 | 202 | 204 | 304;
  kind: SuccessKind;
  description: string;
  /** The whole JSON body of this answer, when it is not the route's `response`. */
  body?: ZodTypeAny;
  statusV2?: StatusV2Side;
}

export interface QueryParam {
  name: string;
  description: string;
  required?: boolean;
}

export interface RouteDoc {
  method: Method;
  /** OpenAPI form: `/api/trips/{tripId}`. */
  path: string;
  summary: string;
  tag: string;
  /** Default: bearer. */
  auth?: Auth;
  /** A bearer route that also answers an account whose address is not verified (no `email_not_verified`). */
  anyEmail?: true;
  /** The JSON body the route validates, or `image` for a raw picture. */
  body?: ZodTypeAny | 'image';
  query?: readonly QueryParam[];
  /** Request headers the route reads besides the shared ones (Authorization, If-Match, Idempotency-Key). */
  headers?: readonly QueryParam[];
  /** A sentence for the operation's description, when the summary is not enough. */
  description?: string;
  /** Default: one 200 with a JSON body. */
  ok?: readonly SuccessDoc[];
  /**
   * The JSON body of every `json` or `download` success of the route (validation/responses.ts): usually
   * `R.envelope(R.Something)`, `R.MessageResponse` or `R.AckResponse`. Required: response-coverage.test.ts fails without it.
   */
  response?: ZodTypeAny;
  /** Accepts Idempotency-Key (routes/idempotency.ts). */
  idempotent?: true;
  /** The If-Match policy, as contracts/api-preconditions.json writes it down (openapi.test.ts checks they agree). */
  ifMatch?: IfMatchPolicy;
  /** A success answers the row's new version in ETag. */
  etag?: true;
  /** The codes this route answers on top of the shared ones, by status. */
  problems?: Readonly<Record<number, readonly string[]>>;
  /**
   * BE-08 (docs/api/status-codes-transition.md): what changes for this route when the backend runs with API_STATUS_V2.
   * The document describes the flag-off answers; this sentence goes into the operation's description.
   */
  statusV2?: string;
  /**
   * BE-08: the error codes that depend on API_STATUS_V2, by side and status, on top of `problems` (which holds the
   * codes of both sides). The If-Match ones (409 or 412 stale_trip) are added from `ifMatch`.
   */
  problemsV2?: Partial<Record<StatusV2Side, Readonly<Record<number, readonly string[]>>>>;
  /**
   * BE-08 point 5: every 201 carries `Location` with the created row, except a route that names here why it has none
   * (it creates nothing a client can address; RFC 9110 section 15.3.2 then takes the target URI as the resource).
   */
  noLocation?: string;
}

/** Mounted, but not part of the public API document. Each one says why. */
export const EXCLUDED: ReadonlyArray<{ method: Method; path: string; reason: string }> = [
  { method: 'get', path: '/', reason: 'Health probe of the reverse proxy; answers JSON outside the problem contract.' },
  { method: 'get', path: '/api/health', reason: 'Liveness probe; answers outside the problem contract on purpose.' },
  { method: 'get', path: '/api/health/ready', reason: 'Readiness probe; answers outside the problem contract on purpose.' },
  { method: 'get', path: '/api/openapi.json', reason: 'This document itself, served in development only.' },
];

/** Mounted with `all` (every method): only the reverse proxy calls it, and Caddy does not publish /internal. */
export const EXCLUDED_ALL: ReadonlyArray<{ path: string; reason: string }> = [
  { path: '/internal/signup-gate', reason: 'Asked by the reverse proxy only; its 429 is plain text by design.' },
];

const json = (description: string, status: SuccessDoc['status'] = 200, extra: Partial<SuccessDoc> = {}): SuccessDoc => ({ status, kind: 'json', description, ...extra });
const created = (description: string): SuccessDoc => json(description, 201);

const TRIP = 'Trips';
const STRUCTURE = 'Itinerary';
const SHARING = 'Sharing';
const BUDGET = 'Budget';
const ACCOUNT = 'Account';
const AUTH = 'Sign-in codes';
const PLACES = 'Places';
const FEEDS = 'Feeds';
const AGENT = 'Planner agent';
const AGENT_OFF = 'Off unless the server runs with AI_AGENT_ENABLED=true: then every /api/agent path is the plain 404 of a route that does not exist.';

const DEST = '/api/trips/{tripId}/destinations/{destId}';
const DAY = `${DEST}/days/{dayId}`;

/** BE-08 point 8: the lists that can grow, paged on request with API_STATUS_V2 (http/pagination.ts). */
const PAGINATED =
  'Optional `limit` (1 to 100) and `cursor` query parameters answer one page in the same order, with `next_cursor` in the ' +
  'envelope and `Link: rel="next"`; a bad one is 422 validation_error. Without them the whole list, as without the flag (point 8).';

/** With API_STATUS_V2, a bad `limit` or `cursor` of a paged list (point 8). */
const PAGED_V2 = { on: { 422: ['validation_error'] } } as const;

const OTP_FAILURES = { 400: ['invalid_code', 'otp_not_found'], 429: ['max_attempts'] } as const;

export const ROUTES: readonly RouteDoc[] = [
  // Account
  {
    method: 'get',
    path: '/api/users/me',
    response: R.envelope(R.Me),
    summary: 'The signed-in user (provisioned on first call).',
    tag: ACCOUNT,
    anyEmail: true,
    ok: [json('The user.'), json('The user, whose row this call provisioned.', 201, { statusV2: 'off' })],
    statusV2: 'Always 200; that the row was just provisioned is `onboarding.is_new` (point 4).',
  },
  { method: 'patch', path: '/api/users/me', response: R.envelope(R.UserProfile), summary: 'Change the name, avatar or preferences.', tag: ACCOUNT, anyEmail: true, body: UpdateUserSchema, problems: { 404: ['not_found'] } },
  {
    method: 'delete',
    path: '/api/users/me',
    response: R.envelope(R.AccountDeleted),
    summary: 'Delete the account. The body confirms it with the address (or "delete").',
    tag: ACCOUNT,
    anyEmail: true,
    body: AccountDeleteSchema,
    ok: [json('Everything finished.'), json('Accepted; the sweeper finishes it.', 202)],
    // step_up_required only with STEPUP_REQUIRE_ACR on (account/stepup.ts); off by default.
    problems: { 403: ['reauth_required', 'step_up_required'], 422: ['confirmation_mismatch'], 503: ['try_again_later'] },
  },
  {
    method: 'get',
    path: '/api/users/me/export',
    response: R.AccountExport,
    summary: 'Download every trip and the account data as one JSON file.',
    tag: ACCOUNT,
    anyEmail: true,
    ok: [{ status: 200, kind: 'download', description: 'The export, as an attachment.' }],
    problems: { 413: ['export_too_large'] },
  },
  { method: 'get', path: '/api/users/me/trips', response: R.envelope(z.array(R.TripListItem)), summary: 'The trips the user owns.', tag: ACCOUNT },
  {
    method: 'get',
    path: '/api/users/me/passkeys',
    response: R.envelope(z.array(R.Passkey)),
    summary: 'The passkeys of the account: id, type, label and registration time. 404 while PASSKEYS_FROM_BACKEND is off.',
    tag: ACCOUNT,
    anyEmail: true,
    problems: { 404: ['not_found'], 503: ['try_again_later'] },
  },
  {
    method: 'get',
    path: '/api/users/me/passkeys/ids', response: R.envelope(R.PasskeyIds),
    summary: 'The WebAuthn user handle and credential ids of the account, for the Signal API. 404 while PASSKEYS_FROM_BACKEND is off.',
    tag: ACCOUNT,
    anyEmail: true,
    problems: { 404: ['not_found'], 503: ['try_again_later'] },
  },
  {
    method: 'delete',
    path: '/api/users/me/passkeys/{credentialId}',
    response: R.envelope(R.PasskeyRemoved),
    summary: 'Remove one passkey; never the last one of an account without a password.',
    tag: ACCOUNT,
    // step_up_required only with STEPUP_REQUIRE_ACR on (roadmap 03): removing a passkey needs a passkey step.
    problems: { 403: ['reauth_required', 'step_up_required'], 404: ['passkey_not_found'], 409: ['last_passkey', 'passkey_busy'], 503: ['try_again_later'] },
  },

  // Sign-in codes, recovery and password change
  {
    method: 'post',
    path: '/api/auth/otp-request',
    response: R.AckResponse,
    summary: 'Mail a sign-in code to the verified address.',
    tag: AUTH,
    noLocation: 'A mailed code is not a resource of the API: nothing to point Location at.',
    ok: [created('The code was sent.')],
    problems: { 422: ['no_email', 'email_not_verified'], 429: ['otp_pending', 'otp_rate_limited'] },
  },
  { method: 'post', path: '/api/auth/otp-verify', response: R.AckResponse, summary: 'Check a sign-in code.', tag: AUTH, body: OtpVerifySchema, problems: OTP_FAILURES },
  {
    method: 'post',
    path: '/api/auth/email-verify/request',
    response: R.AckResponse,
    summary: 'Mail a code that verifies the address.',
    tag: AUTH,
    anyEmail: true,
    noLocation: 'A mailed code is not a resource of the API: nothing to point Location at.',
    ok: [created('The code was sent.'), json('The address was already verified.', 200, { body: R.envelope(R.EmailVerified) })],
    problems: { 422: ['no_email'], 429: ['otp_pending', 'otp_rate_limited'] },
  },
  {
    method: 'post',
    path: '/api/auth/email-verify/confirm',
    response: R.envelope(R.EmailVerified),
    summary: 'Verify the address with the mailed code.',
    tag: AUTH,
    anyEmail: true,
    body: OtpVerifySchema,
    problems: OTP_FAILURES,
  },
  {
    method: 'post',
    path: '/api/auth/recovery/request',
    response: R.MessageResponse,
    summary: 'Ask for a recovery code. The answer is the same whether the account exists or not.',
    tag: AUTH,
    auth: 'none',
    body: RecoveryRequestSchema,
    ok: [json('Generic answer: a code was sent if the account exists.', 202)],
    problems: { 503: ['service_unavailable'] },
  },
  {
    method: 'post',
    path: '/api/auth/recovery/confirm',
    response: R.RecoveryConfirmed,
    summary: 'Set a new password with the recovery code.',
    tag: AUTH,
    auth: 'none',
    body: RecoveryConfirmSchema,
    problems: { 400: ['invalid_code'], 422: ['weak_password', 'recovery_unavailable'], 503: ['service_unavailable'] },
  },
  {
    method: 'post',
    path: '/api/auth/password-change/request',
    response: R.envelope(R.CodeSentTo),
    summary: 'Mail a code that allows a password change.',
    tag: AUTH,
    noLocation: 'A mailed code is not a resource of the API: nothing to point Location at.',
    ok: [created('The code was sent.')],
    problems: { 422: ['no_email', 'email_not_verified'], 429: ['otp_pending', 'otp_rate_limited'], 503: ['service_unavailable'] },
  },
  {
    method: 'post',
    path: '/api/auth/password-change/confirm',
    response: R.AckResponse,
    summary: 'Change the password with the mailed code.',
    tag: AUTH,
    body: PasswordChangeConfirmSchema,
    problems: {
      400: ['invalid_code', 'otp_not_found'],
      422: ['email_not_verified', 'weak_password', 'password_change_unavailable'],
      429: ['max_attempts'],
      503: ['service_unavailable'],
    },
  },

  // Trips
  { method: 'get', path: '/api/trips', response: R.pagedEnvelope(R.TripListItem), summary: 'The trips the user owns.', tag: TRIP, statusV2: PAGINATED, problemsV2: PAGED_V2 },
  { method: 'post', path: '/api/trips', response: R.envelope(R.TripRow), summary: 'Create a trip.', tag: TRIP, body: CreateTripSchema, ok: [created('The new trip.')] },
  {
    method: 'post',
    path: '/api/trips/import',
    response: R.envelope(R.ImportedTrip),
    summary: 'Create a whole trip (destinations, days, activities) in one request, as the AI planner does.',
    tag: TRIP,
    body: ImportTripSchema,
    ok: [created('The new trip.')],
  },
  { method: 'get', path: '/api/trips/shared', response: R.pagedEnvelope(R.SharedTripListItem), summary: 'The trips shared with the user.', tag: SHARING, statusV2: PAGINATED, problemsV2: PAGED_V2 },
  { method: 'get', path: '/api/trips/{tripId}', response: R.envelope(R.TripDetail), summary: 'One trip with everything in it.', tag: TRIP },
  { method: 'patch', path: '/api/trips/{tripId}', response: R.envelope(R.TripRow), ifMatch: 'honoured', etag: true, summary: 'Change a trip.', tag: TRIP, body: UpdateTripSchema },
  { method: 'delete', path: '/api/trips/{tripId}', response: R.MessageResponse, ifMatch: 'honoured', summary: 'Delete a trip.', tag: TRIP },
  { method: 'post', path: '/api/trips/{tripId}/share/revoke', response: R.envelope(R.TripRow), summary: 'Make the trip private and retire its public link.', tag: SHARING },

  // Itinerary
  { method: 'get', path: '/api/trips/{tripId}/destinations', response: R.envelope(z.array(R.DestinationRow)), summary: 'The destinations of a trip.', tag: STRUCTURE },
  {
    method: 'post',
    path: '/api/trips/{tripId}/destinations',
    response: R.envelope(R.DestinationRow),
    summary: 'Add a destination.',
    tag: STRUCTURE,
    body: CreateDestinationSchema,
    idempotent: true,
    ok: [created('The new destination.')],
    problems: { 422: ['trip_quota_exceeded'] },
  },
  { method: 'patch', path: DEST, response: R.envelope(R.DestinationRow), ifMatch: 'required', etag: true, summary: 'Change a destination.', tag: STRUCTURE, body: UpdateDestinationSchema },
  { method: 'delete', path: DEST, response: R.MessageResponse, ifMatch: 'required', summary: 'Delete a destination.', tag: STRUCTURE },
  { method: 'get', path: `${DEST}/days`, response: R.envelope(z.array(R.DayRow)), summary: 'The days of a destination.', tag: STRUCTURE },
  {
    method: 'post',
    path: `${DEST}/days`,
    response: R.envelope(R.DayRow),
    summary: 'Add a day.',
    tag: STRUCTURE,
    body: CreateDaySchema,
    idempotent: true,
    ok: [created('The new day.')],
    problems: { 422: ['trip_quota_exceeded'] },
  },
  { method: 'patch', path: DAY, response: R.envelope(R.DayRow), ifMatch: 'required', etag: true, summary: 'Change a day.', tag: STRUCTURE, body: UpdateDaySchema },
  { method: 'delete', path: DAY, response: R.MessageResponse, ifMatch: 'required', summary: 'Delete a day.', tag: STRUCTURE },
  { method: 'get', path: `${DAY}/activities`, response: R.envelope(z.array(R.ActivityRow)), summary: 'The activities of a day.', tag: STRUCTURE },
  {
    method: 'post',
    path: `${DAY}/activities`,
    response: R.envelope(R.ActivityRow),
    summary: 'Add an activity.',
    tag: STRUCTURE,
    body: CreateActivitySchema,
    idempotent: true,
    ok: [created('The new activity.')],
    problems: { 422: ['trip_quota_exceeded'] },
  },
  {
    method: 'post',
    path: `${DAY}/activities/reorder`,
    response: R.envelope(z.array(R.ActivityRow)),
    ifMatch: 'required',
    etag: true,
    summary: 'Put the activities of a day in a new order.',
    tag: STRUCTURE,
    body: ReorderActivitiesSchema,
    problemsV2: { off: { 400: ['invalid_order'] }, on: { 409: ['ordering_mismatch'], 422: ['invalid_order'] } },
    statusV2:
      'An ordered_ids that is not the places of the day is 409 ordering_mismatch, and one that names a place twice is 422 invalid_order with an issue, instead of 400 invalid_order (point 6).',
  },
  { method: 'patch', path: `${DAY}/activities/{actId}`, response: R.envelope(R.ActivityRow), ifMatch: 'required', etag: true, summary: 'Change an activity.', tag: STRUCTURE, body: UpdateActivitySchema },
  { method: 'delete', path: `${DAY}/activities/{actId}`, response: R.MessageResponse, ifMatch: 'required', summary: 'Delete an activity.', tag: STRUCTURE },
  {
    method: 'post',
    path: `${DAY}/activities/{actId}/move`,
    response: R.envelope(R.MoveResult),
    ifMatch: 'optional',
    summary: 'Move an activity to another day of the trip.',
    tag: STRUCTURE,
    body: MoveActivitySchema,
  },
  // The place bank (0039, docs/design/PLACE-BANK.md): ideas of the trip without a day.
  { method: 'get', path: '/api/trips/{tripId}/bank', response: R.envelope(z.array(R.BankPlaceRow)), summary: 'The ideas of the trip that have no day yet (the place bank).', tag: STRUCTURE },
  {
    method: 'post',
    path: '/api/trips/{tripId}/bank',
    response: R.envelope(R.BankPlaceRow),
    summary: 'Add an idea to the place bank.',
    tag: STRUCTURE,
    body: CreateBankPlaceSchema,
    idempotent: true,
    ok: [created('The new idea.')],
    problems: { 422: ['trip_quota_exceeded'] },
  },
  {
    method: 'patch',
    path: '/api/trips/{tripId}/bank/{bankId}', response: R.envelope(R.BankPlaceRow),
    ifMatch: 'required',
    etag: true,
    summary: 'Edit an idea of the place bank (name, notes, city, place).',
    description: 'destination_id (0043) is the city of the trip the idea is for, or null for the whole trip; a city of another trip is 422 validation_error (stop_not_in_trip).',
    tag: STRUCTURE,
    body: UpdateBankPlaceSchema,
  },
  { method: 'delete', path: '/api/trips/{tripId}/bank/{bankId}', response: R.MessageResponse, ifMatch: 'required', summary: 'Remove an idea from the place bank.', tag: STRUCTURE },
  {
    method: 'post',
    path: '/api/trips/{tripId}/bank/{bankId}/schedule',
    response: R.envelope(R.ActivityRow),
    ifMatch: 'required',
    idempotent: true,
    summary: 'Give an idea a day: it leaves the bank and becomes an activity of that day, in one transaction.',
    description: 'If-Match is the version of the idea. The answer is the new activity. A repeat with the same Idempotency-Key answers the first answer.',
    tag: STRUCTURE,
    body: ScheduleBankPlaceSchema,
    problems: { 422: ['trip_quota_exceeded'] },
  },
  {
    method: 'post',
    path: `${DAY}/activities/{actId}/to-bank`, response: R.envelope(R.BankPlaceRow),
    ifMatch: 'required',
    idempotent: true,
    summary: 'Give a place of a day back to the place bank: it leaves the day and becomes an idea of its city, in one transaction.',
    description: 'If-Match is the version of the place. The answer is the new idea. A repeat with the same Idempotency-Key answers the first answer.',
    tag: STRUCTURE,
    problems: { 422: ['trip_quota_exceeded'] },
  },
  { method: 'get', path: `${DEST}/hotel`, response: R.envelope(R.HotelRow), summary: 'The hotel of a destination.', tag: STRUCTURE, problems: { 404: ['hotel_not_found'] } },
  { method: 'put', path: `${DEST}/hotel`, response: R.envelope(R.HotelRow), ifMatch: 'required', etag: true, summary: 'Set the hotel of a destination.', tag: STRUCTURE, body: UpsertHotelSchema },
  { method: 'delete', path: `${DEST}/hotel`, response: R.MessageResponse, ifMatch: 'required', summary: 'Remove the hotel of a destination.', tag: STRUCTURE },
  { method: 'get', path: '/api/trips/{tripId}/transits', response: R.envelope(z.array(R.TransitRow)), summary: 'The transit legs of a trip.', tag: STRUCTURE },
  {
    method: 'post',
    path: '/api/trips/{tripId}/transits',
    response: R.envelope(R.TransitRow),
    summary: 'Add a transit leg.',
    tag: STRUCTURE,
    body: CreateTransitSchema,
    ok: [created('The new leg.')],
  },
  { method: 'patch', path: '/api/trips/{tripId}/transits/{transitId}', response: R.envelope(R.TransitRow), ifMatch: 'required', etag: true, summary: 'Change a transit leg.', tag: STRUCTURE, body: UpdateTransitSchema },
  { method: 'delete', path: '/api/trips/{tripId}/transits/{transitId}', response: R.MessageResponse, ifMatch: 'required', summary: 'Delete a transit leg.', tag: STRUCTURE },

  // Cover picture
  {
    method: 'get',
    path: '/api/trips/{tripId}/cover',
    summary: 'The uploaded cover picture.',
    tag: TRIP,
    query: [{ name: 'v', description: 'The cover version; a URL that names it can be cached for good.' }],
    ok: [
      { status: 200, kind: 'image', description: 'The picture.' },
      { status: 304, kind: 'empty', description: 'If-None-Match names this version.' },
    ],
    problems: { 404: ['no_cover'] },
  },
  {
    method: 'put',
    path: '/api/trips/{tripId}/cover',
    response: R.envelope(R.CoverSaved),
    summary: 'Upload the cover picture (WebP or JPEG, the bytes as the body).',
    tag: TRIP,
    body: 'image',
    problems: {
      400: ['cover_empty'],
      413: ['cover_too_large', 'cover_quota_exceeded'],
      415: ['cover_unsupported_type', 'cover_type_mismatch'],
      422: ['cover_malformed', 'cover_dimensions'],
    },
  },
  { method: 'delete', path: '/api/trips/{tripId}/cover', response: R.MessageResponse, summary: 'Remove the uploaded cover picture.', tag: TRIP },

  // Calendar feed
  {
    method: 'get',
    path: '/api/trips/{tripId}/calendar',
    response: R.envelope(R.CalendarLink),
    summary: 'The private calendar link of a trip, if it is on.',
    tag: FEEDS,
    problems: { 403: ['insufficient_role'] },
  },
  {
    method: 'post',
    path: '/api/trips/{tripId}/calendar',
    response: R.envelope(R.CalendarLink),
    summary: 'Turn the private calendar link on.',
    tag: FEEDS,
    ok: [created('The link was created.'), json('The link was already on.')],
  },
  { method: 'post', path: '/api/trips/{tripId}/calendar/reset', response: R.envelope(R.CalendarLink), summary: 'Replace the private calendar link.', tag: FEEDS },
  { method: 'delete', path: '/api/trips/{tripId}/calendar', response: R.envelope(R.CalendarLink), summary: 'Turn the private calendar link off.', tag: FEEDS },
  {
    method: 'get',
    path: '/api/calendar/{file}',
    summary: 'The calendar subscription feed (`<token>.ics`). The token in the path is the credential.',
    tag: FEEDS,
    auth: 'feed_token',
    ok: [{ status: 200, kind: 'calendar', description: 'The trip as iCalendar.' }],
  },

  // Collaborators, invitations and ownership transfer
  { method: 'get', path: '/api/trips/{tripId}/collaborators', response: R.envelope(R.Collaborators), summary: 'The collaborators of a trip.', tag: SHARING },
  {
    method: 'post',
    path: '/api/trips/{tripId}/collaborators',
    response: R.InviteAnswer,
    summary: 'Invite someone by address.',
    tag: SHARING,
    body: InviteCollaboratorSchema,
    ok: [json('The invitation was recorded; the mail goes out in the background.', 202)],
    problems: { 409: ['collaborator_limit'], 422: ['invite_self'] },
  },
  {
    method: 'patch',
    path: '/api/trips/{tripId}/collaborators/{collaboratorId}',
    response: R.envelope(R.CollaboratorChanged),
    summary: 'Change the role of a collaborator.',
    tag: SHARING,
    body: UpdateCollaboratorSchema,
  },
  { method: 'delete', path: '/api/trips/{tripId}/collaborators/{collaboratorId}', response: R.MessageResponse, summary: 'Remove a collaborator or an invitation.', tag: SHARING },
  {
    method: 'post',
    path: '/api/trips/{tripId}/collaborators/{collaboratorId}/resend',
    response: R.envelope(R.InvitationRenewed),
    summary: 'Send a pending invitation again.',
    tag: SHARING,
    problems: { 409: ['collaborator_limit'] },
  },
  { method: 'delete', path: '/api/trips/{tripId}/membership', response: R.MessageResponse, summary: 'Leave a trip shared with you.', tag: SHARING, problems: { 403: ['owner_cannot_leave'] } },
  { method: 'get', path: '/api/trips/invitations', response: R.envelope(z.array(R.Invitation)), summary: 'The invitations waiting for the user.', tag: SHARING },
  { method: 'post', path: '/api/trips/invitations/{invitationId}/accept', response: R.envelope(R.InvitationAccepted), summary: 'Accept an invitation.', tag: SHARING, problems: { 410: ['invitation_expired'] } },
  { method: 'post', path: '/api/trips/invitations/{invitationId}/decline', response: R.MessageResponse, summary: 'Decline an invitation.', tag: SHARING },
  { method: 'post', path: '/api/trips/invitations/{invitationId}/block', response: R.MessageResponse, summary: 'Decline and block the inviter.', tag: SHARING },
  { method: 'get', path: '/api/trips/invitations/settings', response: R.envelope(R.InvitationSettings), summary: 'The invitation settings and blocked inviters.', tag: SHARING },
  { method: 'put', path: '/api/trips/invitations/settings', response: R.envelope(R.InvitationSettings), summary: 'Change the invitation settings.', tag: SHARING, body: InvitationSettingsSchema },
  { method: 'delete', path: '/api/trips/invitations/blocks/{blockId}', response: R.MessageResponse, summary: 'Unblock an inviter.', tag: SHARING },
  {
    method: 'post',
    path: '/api/trips/{tripId}/transfer',
    response: R.envelope(R.TransferProposed),
    summary: 'Offer the ownership of a trip to a collaborator.',
    tag: SHARING,
    body: ProposeTransferSchema,
    ok: [created('The offer.')],
  },
  { method: 'delete', path: '/api/trips/{tripId}/transfer', response: R.MessageResponse, summary: 'Withdraw the ownership offer.', tag: SHARING },
  { method: 'get', path: '/api/trips/transfers', response: R.envelope(z.array(R.TransferOffer)), summary: 'The ownership offers waiting for the user.', tag: SHARING },
  { method: 'post', path: '/api/trips/transfers/{tripId}/accept', response: R.envelope(R.TransferAccepted), summary: 'Accept an ownership offer.', tag: SHARING, problems: { 410: ['transfer_expired'] } },
  { method: 'post', path: '/api/trips/transfers/{tripId}/decline', response: R.MessageResponse, summary: 'Decline an ownership offer.', tag: SHARING },

  // Invite links (0040, docs/design/INVITATIONS.md): the token is shown once; whoever holds it joins with its role
  {
    method: 'get',
    path: '/api/trips/{tripId}/invite-links', response: R.envelope(z.array(R.InviteLink)),
    summary: 'The live invite links of a trip (never their tokens).',
    tag: SHARING,
    problems: { 403: ['insufficient_role'] },
  },
  {
    method: 'post',
    path: '/api/trips/{tripId}/invite-links', response: R.envelope(R.InviteLinkCreated),
    summary: 'Make an invite link with a role. The answer carries the token, once.',
    tag: SHARING,
    body: CreateInviteLinkSchema,
    ok: [created('The link, with its token.')],
    problems: { 409: ['invite_link_limit'] },
  },
  {
    method: 'delete',
    path: '/api/trips/{tripId}/invite-links/{linkId}', response: R.MessageResponse,
    summary: 'Revoke an invite link.',
    tag: SHARING,
  },
  {
    method: 'post',
    path: '/api/trips/invitations/link', response: R.envelope(R.InviteLinkJoined),
    summary: 'Join a trip with an invite link token.',
    tag: SHARING,
    body: JoinInviteLinkSchema,
    problems: { 404: ['not_found'], 409: ['collaborator_limit'], 410: ['invite_link_gone'] },
  },

  // Budget
  {
    method: 'get',
    path: '/api/trips/{tripId}/budget',
    response: R.envelope(R.Budget),
    summary: 'The main currency and the exchange rates.',
    tag: BUDGET,
    problems: { 403: ['insufficient_role'] },
  },
  { method: 'put', path: '/api/trips/{tripId}/budget', response: R.envelope(R.Budget), ifMatch: 'honoured', etag: true, summary: 'Set the main currency.', tag: BUDGET, body: SetBaseCurrencySchema },
  {
    method: 'put',
    path: '/api/trips/{tripId}/budget/rates/{currency}',
    response: R.envelope(R.RateRow),
    ifMatch: 'honoured',
    etag: true,
    summary: 'Set the rate of a currency against the main one.',
    tag: BUDGET,
    body: SetRateSchema,
  },
  { method: 'delete', path: '/api/trips/{tripId}/budget/rates/{currency}', response: R.MessageResponse, ifMatch: 'honoured', etag: true, summary: 'Remove a rate.', tag: BUDGET },
  {
    method: 'get',
    path: '/api/trips/{tripId}/expenses',
    response: R.pagedEnvelope(R.ExpenseRow),
    summary: 'The expenses of a trip.',
    tag: BUDGET,
    problems: { 403: ['insufficient_role'] },
    statusV2: PAGINATED,
    problemsV2: PAGED_V2,
  },
  {
    method: 'post',
    path: '/api/trips/{tripId}/expenses',
    response: R.envelope(R.ExpenseRow),
    summary: 'Add an expense.',
    tag: BUDGET,
    body: CreateExpenseSchema,
    idempotent: true,
    ok: [created('The new expense.')],
  },
  { method: 'patch', path: '/api/trips/{tripId}/expenses/{expenseId}', response: R.envelope(R.ExpenseRow), ifMatch: 'honoured', etag: true, summary: 'Change an expense.', tag: BUDGET, body: UpdateExpenseSchema },
  { method: 'delete', path: '/api/trips/{tripId}/expenses/{expenseId}', response: R.MessageResponse, ifMatch: 'honoured', summary: 'Delete an expense.', tag: BUDGET },

  // Public pages
  { method: 'get', path: '/api/public/trips/{slug}', response: R.envelope(R.PublicTrip), summary: 'A public trip, by its link.', tag: SHARING, auth: 'none', problems: { 400: ['invalid_slug'] } },
  {
    method: 'get',
    path: '/api/public/trips/{slug}/cover',
    summary: 'The cover picture of a public trip.',
    tag: SHARING,
    auth: 'none',
    query: [{ name: 'v', description: 'The cover version; a URL that names it can be cached for a day.' }],
    ok: [
      { status: 200, kind: 'image', description: 'The picture.' },
      { status: 304, kind: 'empty', description: 'If-None-Match names this version.' },
    ],
    problems: { 400: ['invalid_slug'] },
  },

  // Places and city news (server-side proxies)
  {
    method: 'get',
    path: '/api/geocode',
    response: R.envelope(z.array(R.GeocodeResult)),
    summary: 'Search a place by name (Nominatim, through the server).',
    tag: PLACES,
    query: [
      { name: 'q', description: 'What to look for.', required: true },
      { name: 'countrycodes', description: 'Comma-separated ISO 3166-1 alpha-2 codes.' },
      { name: 'viewbox', description: 'lon1,lat1,lon2,lat2: the area to prefer.' },
      { name: 'bounded', description: '1: only inside the viewbox.' },
    ],
    problems: {
      400: ['invalid_query', 'invalid_countrycodes', 'invalid_viewbox'],
      429: ['geocoder_busy'],
      502: ['upstream_unavailable'],
      503: ['geocoder_not_configured'],
    },
  },
  {
    method: 'get',
    path: '/api/geocode/reverse', response: R.envelope(R.ReverseGeocode),
    summary: 'The name of a point (Nominatim reverse, through the server); data is null where there is no address.',
    tag: PLACES,
    query: [
      { name: 'lat', description: 'Latitude, rounded to 4 decimals before it is sent or cached.', required: true },
      { name: 'lon', description: 'Longitude, rounded to 4 decimals before it is sent or cached.', required: true },
    ],
    problems: {
      400: ['invalid_coordinates'],
      429: ['geocoder_busy'],
      502: ['upstream_unavailable'],
      503: ['geocoder_not_configured'],
    },
  },
  {
    method: 'get',
    path: '/api/suggestions',
    response: z.array(R.Suggestion),
    summary: 'Tourist attractions near a point (Wikidata).',
    tag: PLACES,
    query: [
      { name: 'lat', description: 'Latitude.', required: true },
      { name: 'lng', description: 'Longitude.', required: true },
      { name: 'city', description: 'The city name, to rank the results.' },
    ],
    problems: { 400: ['invalid_coordinates'] },
  },
  {
    method: 'get',
    path: '/api/city-feed',
    response: R.envelope(R.CityFeed),
    summary: 'News or event headlines of a trip city.',
    tag: PLACES,
    query: [
      { name: 'kind', description: 'news or events.', required: true },
      { name: 'city', description: 'The city.', required: true },
      { name: 'country', description: 'The country.' },
      { name: 'lang', description: 'The language of the headlines.' },
    ],
    problems: { 400: ['invalid_kind', 'invalid_city', 'invalid_country', 'invalid_lang'], 502: ['upstream_unavailable'] },
  },
  {
    method: 'get',
    path: '/api/public/city-feed',
    response: R.envelope(R.CityFeed),
    summary: 'News or event headlines of a demo city page (no account; only the demo cities).',
    tag: PLACES,
    auth: 'none',
    query: [
      { name: 'kind', description: 'news or events.', required: true },
      { name: 'city', description: 'The demo page key (kyoto, osaka, ...).', required: true },
      { name: 'lang', description: 'The language of the headlines.' },
    ],
    problems: { 400: ['invalid_kind', 'invalid_city', 'invalid_lang'], 502: ['upstream_unavailable'] },
  },

  // Planner agent (item 15, docs/design/agente-planner.md), off by default
  {
    method: 'get',
    path: '/api/agent/status',
    response: R.envelope(R.AgentStatus),
    summary: 'Whether the planner agent is on, its providers and the longest request. The editor shows its entry point only on this 200.',
    tag: AGENT,
    description: AGENT_OFF,
  },
  {
    method: 'post',
    path: '/api/agent/trips/{tripId}/runs',
    response: R.envelope(R.AgentRunCreated),
    summary: 'Run the planner agent on a trip the caller can read, with their own model key. It reads the trip and proposes changes; it writes nothing.',
    tag: AGENT,
    body: AgentRunRequestSchema,
    headers: [{ name: 'X-AI-Key', description: "The caller's own key for the chosen provider. Used for this request only: never stored, logged or echoed.", required: true }],
    description: AGENT_OFF,
    ok: [created('The run, its answer and its proposal (null when nothing valid was proposed).')],
    problems: { 400: ['ai_key_required', 'ai_key_in_model'], 429: ['agent_daily_limit'], 502: ['ai_provider_error'], 503: ['agent_delegation_unavailable'], 504: ['ai_provider_timeout'] },
  },
  { method: 'get', path: '/api/agent/runs/{runId}', response: R.envelope(R.AgentRun), summary: "One of the caller's planner runs, with its proposal.", tag: AGENT, description: AGENT_OFF },
  {
    method: 'post',
    path: '/api/agent/proposals/{proposalId}/accept',
    response: R.envelope(R.AgentAccepted),
    summary: 'Apply one of the caller\'s proposals, all or nothing, if they can still edit the trip. Each change carries the version the agent read.',
    tag: AGENT,
    description: AGENT_OFF,
    statusV2: 'A place changed since the run is 412 instead of 409, with the same code stale_trip.',
    problemsV2: { off: { 409: ['stale_trip'] }, on: { 412: ['stale_trip'] } },
    problems: {
      403: ['insufficient_role'],
      409: ['proposal_not_pending', 'proposal_expired'],
      422: ['trip_quota_exceeded'],
      503: ['agent_accept_unavailable'],
    },
  },

  // Places near the hotel (roadmap ficha 07), off by default
  {
    method: 'get',
    path: '/api/nearby/trips/{tripId}/destinations/{destId}', response: R.envelope(R.NearbyPlaces),
    summary: "The trip's places within radius_m metres of the stop's hotel, nearest first, with their distance in whole metres.",
    tag: TRIP,
    description:
      'Off unless the server runs with PLACES_NEARBY_ENABLED=true: then every /api/nearby path is the plain 404 of a route that does not exist. ' +
      'Measured with PostGIS when the extension is installed and with the haversine formula otherwise; both give the same list.',
    query: [
      { name: 'radius_m', description: 'Whole metres, 1 to 50000; default 1000.' },
      { name: 'limit', description: 'At most this many places, 1 to 200; default 50.' },
    ],
    problems: { 403: ['insufficient_role'], 409: ['hotel_without_location'], 422: ['validation_error'] },
  },

  // Browser error reports
  {
    method: 'post',
    path: '/api/client-errors',
    summary: 'Report an uncaught browser error. No cookie, token or address is read or kept.',
    tag: FEEDS,
    auth: 'none',
    body: ClientErrorSchema,
    ok: [{ status: 204, kind: 'empty', description: 'Recorded.' }],
  },
  {
    method: 'post',
    path: '/api/web-vitals',
    summary: 'Report the Web Vitals of one sampled page load (page kind and five numbers). Off unless WEB_VITALS_BEACON_ENABLED: then 404.',
    tag: FEEDS,
    auth: 'none',
    body: WebVitalsSchema,
    ok: [{ status: 204, kind: 'empty', description: 'Logged (no table).' }],
    problems: { 404: ['not_found'] },
  },
];
