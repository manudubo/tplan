import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { dateConflict, isRlsViolation, pgErrorCode } from '../db/pg-errors';
import { EmailConflictError } from '../db/queries/users';
import { KeycloakAdminError } from '../auth/keycloak-admin';
import { log } from '../observability/logger';
import { requestIdOf, routeLabel } from './request-context';
import { apiIssue } from '../validation/issues';
import { problem, type ProblemStatus } from '../http/problem';

function where(c: Context) {
  return { request_id: requestIdOf(c), method: c.req.method, route: routeLabel(c) };
}

type Mapped = { status: 400 | 409; error: string; code: string };

/** Codes for a deliberate HTTPException (Hono's own 4xx, e.g. a malformed JSON body), which carries no code. */
const HTTP_EXCEPTION_CODES: Partial<Record<number, string>> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
};

// Input the database itself rejected: the client sent something invalid that
// validation let through (bad numeric/date text, out-of-range value, CHECK).
const CLIENT_ERRORS: Record<string, Mapped> = {
  '22P02': { status: 400, error: 'Invalid input', code: 'invalid_input' }, // invalid_text_representation
  '22003': { status: 400, error: 'Invalid input', code: 'invalid_input' }, // numeric_value_out_of_range
  '22007': { status: 400, error: 'Invalid input', code: 'invalid_input' }, // invalid_datetime_format
  '22008': { status: 400, error: 'Invalid input', code: 'invalid_input' }, // datetime_field_overflow
  '22001': { status: 400, error: 'Invalid input', code: 'invalid_input' }, // string_data_right_truncation
  '22021': { status: 400, error: 'Invalid input', code: 'invalid_input' }, // character_not_in_repertoire (NUL in text)
  '22P05': { status: 400, error: 'Invalid input', code: 'invalid_input' }, // untranslatable_character (\u0000 in jsonb)
  '23514': { status: 400, error: 'Invalid input', code: 'constraint_violation' }, // check_violation
  '23505': { status: 409, error: 'Conflict', code: 'conflict' }, // unique_violation
  '23503': { status: 409, error: 'Conflict', code: 'conflict' }, // foreign_key_violation
  // Concurrency losers that survived the bounded retry in db/retry.ts: the
  // request raced another one and lost; repeating it is safe.
  '40P01': { status: 409, error: 'Conflict', code: 'concurrent_update' }, // deadlock_detected
  '40001': { status: 409, error: 'Conflict', code: 'concurrent_update' }, // serialization_failure
};

/**
 * Global error handler (M-09). Routes no longer swallow errors in
 * `catch {}` blocks; everything unexpected lands here, is logged as one
 * scrubbed JSON line with the request id and route pattern (never the query
 * string or bound SQL parameters), and gets a generic body — the
 * raw error message is never sent to the client.
 */
export function errorHandler(err: Error, c: Context) {
  if (err instanceof HTTPException && err.status < 500) {
    // Deliberate client errors (e.g. malformed JSON body → 400) keep their
    // status; a 5xx HTTPException is still a server fault, handled below.
    const status = err.status as ProblemStatus;
    return problem(c, status, HTTP_EXCEPTION_CODES[status] ?? 'bad_request', { error: err.message || 'Bad request' });
  }

  if (err instanceof EmailConflictError) {
    // DATA-02: a different account already owns this email.
    log.warn('http.email_conflict', { ...where(c), status: 409 });
    return problem(c, 409, 'email_conflict', { error: err.message });
  }

  if (err instanceof KeycloakAdminError) {
    // ACC-01: a request needed Keycloak to decide something (is the old identity gone?) and it could not
    // answer. Never guessed: the client is asked to retry. The details were logged where it failed.
    log.warn('http.identity_service_unavailable', { ...where(c), status: 503, kind: err.kind });
    c.header('Cache-Control', 'no-store');
    return problem(c, 503, 'service_unavailable', { error: 'try_again_later' });
  }

  const conflict = dateConflict(err);
  if (conflict) {
    // BIZ-07: a date-coherence trigger rejected the write. Its message was
    // written for the user (dates and the user's own destination name only),
    // so it is returned as-is, shaped like a validation error so editor forms
    // show it next to the field.
    log.warn('http.date_conflict', { ...where(c), status: 422, column: conflict.column });
    return problem(c, 422, 'date_conflict', {
      error: conflict.message,
      extensions: { issues: [apiIssue(conflict.column, 'date_conflict', conflict.message)] },
    });
  }

  if (isRlsViolation(err)) {
    // Row-level security (migration 0041) refused a write: the row's trip is not this caller's to write, or it went
    // away while the request ran (a stop deleted under a create). Answered like the ownership check: never 403 (SEC-22).
    log.warn('http.rls_denied', { ...where(c), status: 404 });
    return problem(c, 404, 'not_found', { error: 'Not found' });
  }

  const sqlstate = pgErrorCode(err);
  const mapped = sqlstate ? CLIENT_ERRORS[sqlstate] : undefined;
  if (mapped) {
    log.warn('http.db_client_error', { ...where(c), status: mapped.status, sqlstate, error: err });
    return problem(c, mapped.status, mapped.code, { error: mapped.error });
  }

  // The error is scrubbed by the logger: Drizzle puts the bound parameters
  // (emails, OTP hashes) in its message and pg puts row values in `detail`.
  log.error('http.unhandled_error', { ...where(c), status: 500, error: err });
  return problem(c, 500, 'internal_error', { error: 'Internal server error' });
}
