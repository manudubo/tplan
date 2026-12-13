import type { Context } from 'hono';
import type { Db } from '../db';
import { runIdempotent, type CreateResult } from '../db/queries/idempotency';
import type { ContextVariables, Env } from '../types';
import { PROBLEM_CONTENT_TYPE, problem } from '../http/problem';

// ---------------------------------------------------------------------------
// Idempotency-Key on the two creates a phone may send twice (WP-11, docs/design/mobile-ux-v2/WP-11-change-queue.md):
//
//   no header                         -> the route works exactly as before
//   header not 8-128 of [A-Za-z0-9_-] -> 400 `invalid_idempotency_key`
//   new key                           -> the create runs; its 2xx answer is stored with the key for 7 days
//   same key, same request            -> the stored answer again (same status and body, `Idempotent-Replayed: true`),
//                                        nothing created
//   same key, another path or body    -> 422 `idempotency_key_reused` (the key belongs to the first request: a client
//                                        bug, not a retry; 422 like the other refusals of a well-formed but unusable request)
//   same key while the first runs     -> 409 `idempotency_in_progress` with Retry-After (only without transactions)
//
// A key is matched inside the caller's own account only, after the route's authentication and permission checks, so a
// replay never answers a caller who may no longer write there.
// ---------------------------------------------------------------------------

type Ctx = Context<{ Bindings: Env; Variables: ContextVariables }>;

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export type KeyHeader = { kind: 'none' } | { kind: 'invalid' } | { kind: 'key'; value: string };

export function readIdempotencyKey(c: Ctx): KeyHeader {
  const raw = c.req.header('idempotency-key');
  if (raw === undefined) return { kind: 'none' };
  return KEY_PATTERN.test(raw) ? { kind: 'key', value: raw } : { kind: 'invalid' };
}

/** JSON with object keys sorted, so the same body hashes the same however the client ordered its fields. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function invalidKeyResponse(c: Ctx): Response {
  return problem(c, 400, 'invalid_idempotency_key', {
    error: 'Idempotency-Key must be 8 to 128 characters: letters, digits, hyphen or underscore',
  });
}

/**
 * Send an answer of a create (`CreateResult`): a 2xx as JSON, an error (built with problemBody) as a problem. Errors are
 * never stored, so a replay is always a 2xx.
 */
export function sendCreateResult(c: Ctx, result: CreateResult): Response {
  const status = result.status as 200 | 201 | 400 | 422;
  if (status >= 400) return c.body(JSON.stringify(result.body), status, { 'Content-Type': PROBLEM_CONTENT_TYPE });
  // BE-08 point 5: a 201 names the row it created; a replay sends the Location stored with the first answer.
  if (result.location !== undefined) c.header('Location', result.location);
  return c.json(result.body as object, status);
}

/**
 * BE-08 point 5: where a created row lives, as an absolute path of this API (RFC 9110 section 10.2.2 allows a
 * relative reference). `parts` are the path segments after /api; numbers and strings are percent-encoded.
 */
export function locationOf(...parts: Array<string | number>): string {
  return `/api/${parts.map((p) => encodeURIComponent(String(p))).join('/')}`;
}

/** Set Location on a 201 that is not sent through sendCreateResult. */
export function setLocation(c: Ctx, ...parts: Array<string | number>): void {
  c.header('Location', locationOf(...parts));
}

/**
 * Answer a create under `key`. `body` is the validated request body; the request hash is made from the method, the path
 * and that body. `create` does the checks and the insert and answers the response to send (a non-2xx answer is sent but
 * not remembered, so the same key may be used again once the problem is fixed).
 */
export async function respondIdempotent(
  c: Ctx,
  db: Db,
  userId: number,
  key: string,
  body: unknown,
  create: (db: Db) => Promise<CreateResult>,
): Promise<Response> {
  const hash = await sha256Hex(`${c.req.method} ${c.req.path}\n${canonicalJson(body)}`);
  const outcome = await runIdempotent(db, userId, key, hash, create);
  if (outcome.kind === 'mismatch') {
    return problem(c, 422, 'idempotency_key_reused', { error: 'This Idempotency-Key was already used for a different request', instance: true });
  }
  if (outcome.kind === 'in_progress') {
    return problem(c, 409, 'idempotency_in_progress', { error: 'The first request with this Idempotency-Key is still running', retryAfter: 2, instance: true });
  }
  if (outcome.replayed) c.header('Idempotent-Replayed', 'true');
  return sendCreateResult(c, outcome.response);
}
