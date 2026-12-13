import type { Context } from 'hono';
import type { ClientErrorStatusCode, ServerErrorStatusCode } from 'hono/utils/http-status';

// ---------------------------------------------------------------------------
// RFC 9457 "Problem Details for HTTP APIs", phase 0 (audit 2026-12-12, 07-backend-api.md, Propuestas 2 and BE-08).
//
// Every error answer of the API is built here, so it has one shape:
//
//   { type, title, status, detail, [instance],        RFC 9457 members
//     code, success: false, error,                    the members the frontend reads today (legacy, phase 0)
//     ...extensions }                                 issues (every 422), retryAfter (429), reason, sent_to, ...
//
// with `Content-Type: application/problem+json`. Status codes are the ones the routes answered before, unless the owner
// sets API_STATUS_V2 (http/status-v2.ts, docs/api/status-codes-transition.md: `stale_trip` as 412 and the rest of BE-08
// points 4 to 8). Phase 1 (frontend reads `code` and `type`, sends `Accept: application/problem+json`) and phase 2
// (drop `success` and `error`) are pending: docs/api/README.md.
// ---------------------------------------------------------------------------

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

/**
 * Prefix of every problem `type`. A `tag:` URI (RFC 4151) on a domain the owner controls: an identifier, not a link, so
 * it stays the same when the API moves host or the repo is renamed. The list of types is docs/api/README.md.
 */
export const PROBLEM_TYPE_BASE = 'tag:manudubo.github.io,2026:tplan/problems/';

export type ProblemStatus = ClientErrorStatusCode | ServerErrorStatusCode;

/** A problem body as the API sends it. */
export interface ProblemBody {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance?: string;
  code: string;
  success: false;
  error: string;
  [extension: string]: unknown;
}

export interface ProblemOptions {
  /** The legacy `error` member, exactly as the route answered before (a code or an English sentence). Default: `code`. */
  error?: string;
  /** RFC 9457 `detail`. Default: `error` when it is a sentence, else the title. */
  detail?: string;
  /**
   * Seconds to wait: sent as the `Retry-After` header and as the legacy `retryAfter` member the frontend reads
   * (BE-08 point 3: every 429 carries the header, not only the ones of the rate limiter).
   */
  retryAfter?: number;
  /**
   * true adds `instance`, the request path, where it says something: the row a precondition or an idempotency key is
   * about. Left out by default, so a 404 for a trip you may not see stays the same body as one for a missing trip
   * (SEC-22) and no path holding a secret (the calendar feed token) is echoed.
   */
  instance?: boolean;
  /** Extension members (`issues`, `attemptsLeft`, ...). They cannot replace the members above. */
  extensions?: Record<string, unknown>;
}

/** The member names every problem carries (the contract tests and the OpenAPI schema use this list). */
export const PROBLEM_MEMBERS = ['type', 'title', 'status', 'detail', 'code', 'success', 'error'] as const;

/** "stale_trip" -> "stale-trip": the last segment of the type. */
export function problemSlug(code: string): string {
  return code.replace(/_/g, '-');
}

export function problemType(code: string): string {
  return `${PROBLEM_TYPE_BASE}${problemSlug(code)}`;
}

/** "stale_trip" -> "Stale trip". Fixed per type, as RFC 9457 section 3.1.3 asks of `title`. */
export function problemTitle(code: string): string {
  const words = code.replace(/[_-]+/g, ' ').trim();
  return words.length > 0 ? words[0]!.toUpperCase() + words.slice(1) : 'Error';
}

/** The body of a problem, without sending it (tests, the OpenAPI examples). */
export function problemBody(status: ProblemStatus, code: string, opts: ProblemOptions = {}, instance?: string): ProblemBody {
  const title = problemTitle(code);
  const error = opts.error ?? code;
  const detail = opts.detail ?? (error !== code ? error : title);
  const body: ProblemBody = {
    type: problemType(code),
    title,
    status,
    detail,
    ...(instance !== undefined ? { instance } : {}),
    code,
    success: false,
    error,
  };
  const extensions = {
    // A 422 always has the legacy `issues` list the frontend reads (empty when the rule is not about one field).
    ...(status === 422 ? { issues: [] } : {}),
    ...opts.extensions,
    ...(opts.retryAfter !== undefined ? { retryAfter: opts.retryAfter } : {}),
  };
  for (const [name, value] of Object.entries(extensions)) {
    if (!Object.prototype.hasOwnProperty.call(body, name) && name !== 'instance') body[name] = value;
  }
  return body;
}

/**
 * Answer an error as `application/problem+json`. Headers set before with `c.header` (WWW-Authenticate, Cache-Control)
 * are kept. `code` is the stable machine code (snake_case), the same one the route sent in `code` or `error` before.
 */
export function problem(c: Context, status: ProblemStatus, code: string, opts: ProblemOptions = {}): Response {
  if (opts.retryAfter !== undefined) c.header('Retry-After', String(opts.retryAfter));
  const body = problemBody(status, code, opts, opts.instance === true ? c.req.path : undefined);
  return c.body(JSON.stringify(body), status, { 'Content-Type': PROBLEM_CONTENT_TYPE });
}
