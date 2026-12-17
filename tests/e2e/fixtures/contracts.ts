import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Single source of truth shared by the Playwright FAKES (mockApi, mockSessionIdp, mockKeycloak,
 * the fakeIdp/fakeApi of qa-followup.spec.ts) and the CONTRACT specs that call the real Keycloak
 * and backend (contract-idp.spec.ts, contract-api.spec.ts). The facts live in contracts/*.json;
 * a fake builds its answers from here, the contract spec proves the real services still answer
 * the same, and fake-fidelity.spec.ts proves the fakes do. docs/design/TEST-FIDELITY.md.
 */

const CONTRACTS_DIR = path.resolve(__dirname, '../../../contracts');
const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(path.join(CONTRACTS_DIR, file), 'utf8')) as T;

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

export interface ApiErrorContract {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string> | string[];
  issueKeys?: string[];
  extraBodyKeys?: string[];
}

export type Skeleton = string | Skeleton[] | { [key: string]: Skeleton };

export interface ApiContract {
  /** RFC 9457 phase 0: what the real backend adds to every error (contract-api.spec.ts checks it; the fakes do not). */
  problem: { contentType: string; members: string[] };
  errors: Record<
    | 'unauthorizedMissing' | 'unauthorizedInvalid' | 'emailNotVerified' | 'validation' | 'tripNotFound'
    | 'invalidTripId' | 'invalidSlug' | 'hotelNotFound' | 'internal' | 'rateLimited'
    | 'reauthRequired' | 'confirmationMismatch' | 'accountDeleting' | 'emailConflict'
    | 'lastPasskey' | 'passkeyBusy' | 'passkeyNotFound' | 'tryAgainLater',
    ApiErrorContract
  >;
  deleteMessages: Record<'trip' | 'destination' | 'day' | 'activity' | 'hotel', string>;
  statuses: Record<string, number>;
  /** BE-08: the entries of `statuses` that change with API_STATUS_V2 on (and a `_doc`). */
  statusesV2: Record<string, number | string>;
  shapes: Record<'trip' | 'tripListItem' | 'destination' | 'hotel' | 'day' | 'activity' | 'tripDetail' | 'me', Skeleton>;
}

export const apiContract = readJson<ApiContract>('api-fidelity.json');

/**
 * BE-08 (docs/api/status-codes-transition.md): the backend answers the v2 statuses with API_STATUS_V2=true. A Playwright
 * run started with the same variable makes the fakes answer them and the contract specs expect them, so one suite checks
 * either phase. Unset (CI today): the statuses of before.
 */
export const apiStatusV2 = /^(true|1)$/i.test((process.env['API_STATUS_V2'] ?? '').trim());

/** BE-08 point 7: the status of a stale If-Match (409 stale_trip, 412 with the same code under API_STATUS_V2). */
export const staleTripStatus: 409 | 412 = apiStatusV2 ? 412 : 409;

/** The status of `name` in `statuses`, or its v2 value when the run has API_STATUS_V2 on. */
export function apiStatus(name: string): number {
  const v2 = apiStatusV2 ? apiContract.statusesV2[name] : undefined;
  return typeof v2 === 'number' ? v2 : apiContract.statuses[name]!;
}

// ---------------------------------------------------------------------------
// If-Match (QA-01): contracts/api-preconditions.json, run against the real handlers by
// backend/src/routes/precondition-contract.test.ts and against the fakes by fake-preconditions.spec.ts.
// ---------------------------------------------------------------------------

export type PreconditionRow = 'trip' | 'destination' | 'day' | 'dayOrder' | 'activity' | 'hotel' | 'transit' | 'bank' | 'budget' | 'expense';
export type PreconditionHeader = null | 'current' | 'weak' | 'stale' | 'malformed';

export interface PreconditionWrite {
  id: string;
  method: string;
  path: string;
  body?: Record<string, unknown>;
  row: PreconditionRow;
  policy: 'required' | 'optional' | 'honoured';
  etag?: boolean;
  deletes?: boolean;
}

export interface PreconditionScenario {
  id: string;
  as: 'owner' | 'ownerWithEditor' | 'editor';
  ifMatch: PreconditionHeader;
  status: number;
  /** BE-08 point 7: the status instead when API_STATUS_V2 is on. */
  statusV2?: number;
  code?: string;
  written: boolean;
  version?: 'bumped' | 'same';
}

export interface PreconditionContract {
  writes: PreconditionWrite[];
  policies: Record<PreconditionWrite['policy'], PreconditionScenario[]>;
}

export const preconditionContract = readJson<PreconditionContract>('api-preconditions.json');

/**
 * GET /public/trips/:slug: the detail shape without what is private to a signed-in caller: the owner's user_id,
 * the caller's role and permissions, the place bank (ideas are planning notes of the members, 0039), and the legs' booking
 * reference and price (the owner's private data, not in the public payload).
 */
export const publicTripShape: Skeleton = (() => {
  const { user_id: _owner, role: _role, permissions: _permissions, 'bank?': _bank, transits, ...rest } =
    apiContract.shapes.tripDetail as { [key: string]: Skeleton };
  const [leg] = transits as [{ [key: string]: Skeleton }];
  const { reference_code: _reference, price_minor: _price, price_currency: _currency, ...publicLeg } = leg;
  return withoutVersionKeys({ ...rest, transits: [publicLeg] }) as Skeleton;
})();

/** The row `version` and the day's `order_version` are internal counters (backend WITHOUT_VERSION): the public payload has none, at any depth. */
function withoutVersionKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutVersionKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'version' && k !== 'order_version').map(([k, v]) => [k, withoutVersionKeys(v)]));
  }
  return value;
}

/** A Playwright `route.fulfill()` argument for one of the backend's documented error answers. */
export function apiError(
  name: keyof ApiContract['errors'],
  extra: Record<string, unknown> = {},
): { status: number; contentType: string; headers?: Record<string, string>; body: string } {
  const c = apiContract.errors[name];
  return {
    status: c.status,
    contentType: 'application/json',
    ...(c.headers && !Array.isArray(c.headers) ? { headers: c.headers } : {}),
    body: JSON.stringify({ ...c.body, ...extra }),
  };
}

/** 422 body the backend answers for invalid input: one issue per failing field. */
export function validationFailure(issues: Array<{ path: string; message: string; code?: string; params?: Record<string, unknown> }>) {
  // FP-15: each issue also carries the validator's code and params (the frontend translates them in one helper).
  return apiError('validation', { issues: issues.map((i) => ({ code: 'invalid', params: {}, ...i })) });
}

// --- skeleton conformance ---------------------------------------------------

const TYPE_TESTS: Record<string, (v: unknown) => boolean> = {
  int: (v) => typeof v === 'number' && Number.isInteger(v),
  string: (v) => typeof v === 'string',
  bool: (v) => typeof v === 'boolean',
  date: (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v),
  datetime: (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d{2}-\d{2}T/.test(v),
  uuid: (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v),
  numeric: (v) => typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v),
  json: (v) => typeof v === 'object' && v !== null && !Array.isArray(v),
};

/**
 * Differences between `value` and `skeleton` (empty = conforms). Exact key sets (extra and missing
 * keys are both reported); a decimal coordinate must be a string, as Postgres numeric is on the wire.
 */
export function shapeDiffs(value: unknown, skeleton: Skeleton, at = '$'): string[] {
  if (typeof skeleton === 'string') {
    const alternatives = skeleton.split('|');
    if (value === null) return alternatives.includes('null') ? [] : [`${at}: null, expected ${skeleton}`];
    const ok = alternatives.some((t) => TYPE_TESTS[t]?.(value));
    return ok ? [] : [`${at}: ${JSON.stringify(value)} is not ${skeleton}`];
  }
  if (Array.isArray(skeleton)) {
    if (!Array.isArray(value)) return [`${at}: expected an array, got ${JSON.stringify(value)}`];
    return value.flatMap((item, i) => shapeDiffs(item, skeleton[0]!, `${at}[${i}]`));
  }
  if ('$nullable' in skeleton) {
    return value === null ? [] : shapeDiffs(value, skeleton['$nullable']!, at);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return [`${at}: expected an object, got ${JSON.stringify(value)}`];
  }
  const diffs: string[] = [];
  const obj = value as Record<string, unknown>;
  const declared = new Map(Object.entries(skeleton).map(([k, v]) => [k.replace(/\?$/, ''), { optional: k.endsWith('?'), skeleton: v }]));
  for (const [key, { optional, skeleton: child }] of declared) {
    if (!(key in obj)) {
      if (!optional) diffs.push(`${at}.${key}: missing`);
      continue;
    }
    diffs.push(...shapeDiffs(obj[key], child, `${at}.${key}`));
  }
  for (const key of Object.keys(obj)) if (!declared.has(key)) diffs.push(`${at}.${key}: not in the contract`);
  return diffs;
}

/** A decimal as the backend sends it: Postgres numeric(10,7) arrives as a string. */
export const coordinate = (n: number | null | undefined, fractionDigits?: number): string | null =>
  n === null || n === undefined ? null : fractionDigits === undefined ? String(n) : n.toFixed(fractionDigits);

// --- e-mail code flows (contracts/auth-flows.json, which backend + frontend unit tests already share) ---

interface FlowCase { id: string; endpoint: string; status: number; headers?: Record<string, string>; body: Record<string, unknown> }
const authFlowCases = readJson<{ cases: FlowCase[] }>('auth-flows.json').cases;

/**
 * The answer of one case of contracts/auth-flows.json as a fake response ("<number>" placeholders
 * become `retryAfter`): backend/src/routes/auth-flows-contract.test.ts proves the real routes answer
 * it, frontend/tests/auth-flows-contract.test.ts that the app reads it.
 */
export function flowAnswer(id: string, retryAfter = 30): { status: number; headers?: Record<string, string>; body: Record<string, unknown> } {
  const found = authFlowCases.find((c) => c.id === id);
  if (!found) throw new Error(`no auth-flows case ${id}`);
  const fill = (v: unknown): unknown => (v === '<number>' ? retryAfter : v);
  return {
    status: found.status,
    ...(found.headers ? { headers: Object.fromEntries(Object.entries(found.headers).map(([k, v]) => [k, String(fill(v))])) } : {}),
    body: Object.fromEntries(Object.entries(found.body).map(([k, v]) => [k, fill(v)])),
  };
}

// ---------------------------------------------------------------------------
// IdP
// ---------------------------------------------------------------------------

export interface IdpContract {
  client: string;
  refresh: Record<'sessionEnded' | 'unknownToken', { status: number; body: Record<string, string> }>;
  tokenResponse: { requiredKeys: string[]; tokenType: string };
  accessTokenClaims: string[];
  idTokenClaims: string[];
  authorize: {
    codeFragmentKeys: string[];
    loginRequiredFragmentKeys: string[];
    loginRequiredError: string;
    missingPkceError: string;
    pkceMethod: string;
    badClientOrRedirectStatus: number;
  };
  logout: {
    redirectStatus: number;
    unregisteredRedirectStatus: number;
    noParamsStatus: number;
    hintlessLiveSessionStatus: number;
    clearedCookies: string[];
    sessionCookies: string[];
  };
  tokenEndpointCors: { allowCredentials: string; optionsStatus: number };
  accountCredentials: { types: string[]; entryKeys: string[]; credentialKeys: string[] };
  thirdPartyCookieStep1: { status: number; contentTypePrefix: string; mentions: string[] };
}

export const idpContract = readJson<IdpContract>('idp-fidelity.json');

/** Body of the 400 the token endpoint answers to a refresh whose SSO session is gone. */
export const REFRESH_SESSION_ENDED_BODY = JSON.stringify(idpContract.refresh.sessionEnded.body);

export function jwt(payload: Record<string, unknown>): string {
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.sig`;
}

export interface FakeTokenInput {
  /** Issuer, e.g. http://localhost:8080/realms/japan-trip. */
  iss: string;
  sub: string;
  sid: string;
  name: string;
  preferred_username: string;
  email: string;
  lifetimeS: number;
  /** nonce of the authorization request (ID token only). */
  nonce?: string;
  email_verified?: boolean;
  extra?: Record<string, unknown>;
}

/**
 * A token response with every claim the contract lists (idp-fidelity.json accessTokenClaims /
 * idTokenClaims): a fake that forgets one fails fake-fidelity.spec.ts.
 */
export function fakeTokenResponse(input: FakeTokenInput): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  const common = {
    iat: now,
    sub: input.sub,
    sid: input.sid,
    azp: idpContract.client,
    iss: input.iss,
    name: input.name,
    preferred_username: input.preferred_username,
    email: input.email,
    email_verified: input.email_verified ?? true,
    ...input.extra,
  };
  const claims = { ...common, exp: now + input.lifetimeS, typ: 'Bearer', aud: [idpContract.client, 'account'] };
  return {
    access_token: jwt(claims),
    refresh_token: jwt({ ...common, exp: now + 1800, typ: 'Refresh' }),
    id_token: jwt({ ...common, exp: now + input.lifetimeS, typ: 'ID', aud: idpContract.client, ...(input.nonce !== undefined ? { nonce: input.nonce } : {}) }),
    token_type: idpContract.tokenResponse.tokenType,
    expires_in: input.lifetimeS,
    session_state: input.sid,
  };
}

/**
 * Authorization-endpoint answer for a request, as Keycloak gives it to a client with PKCE required:
 * `error=invalid_request` when the S256 challenge is missing, else the success fragment. Pure
 * function so the fakes and the fidelity spec use the same fragments the real Keycloak sent.
 */
export function authorizeFragment(
  url: URL,
  outcome: { kind: 'code'; sid: string; code: string } | { kind: 'login_required' },
  issuer: string,
): string {
  const state = url.searchParams.get('state') ?? '';
  const q = (o: Record<string, string>): string => new URLSearchParams(o).toString();
  if (url.searchParams.get('code_challenge_method') !== idpContract.authorize.pkceMethod) {
    return q({ error: idpContract.authorize.missingPkceError, error_description: 'Missing parameter: code_challenge_method', state, iss: issuer });
  }
  if (outcome.kind === 'login_required') {
    return q({ error: idpContract.authorize.loginRequiredError, state, iss: issuer });
  }
  return q({ state, session_state: outcome.sid, iss: issuer, code: outcome.code });
}
