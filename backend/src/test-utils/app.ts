/**
 * Route-test helpers. Pair with this mock at the top of the test file (vi.mock
 * is hoisted, so it must live in the test file itself):
 *
 *   vi.mock('../middleware/auth', () => import('../test-utils/fake-auth'));
 *
 * The fake auth middleware trusts the `x-test-sub` header as the Keycloak
 * subject, so a test can act as any user without real JWTs. Everything after
 * authentication (provisioning, routes, SQL) is the real code.
 */
import app from '../index';
import type { Env } from '../types';
import { testEnv, testPool } from './db';
import { isProblemPath, problemViolations } from './problem';
import { responseViolations } from './response-contract';

export interface CallResult {
  status: number;
  body: Record<string, unknown>;
  /** The response headers (ETag of a versioned write, Retry-After, ...). */
  headers: Headers;
}

export async function call(
  method: string,
  path: string,
  opts: {
    sub?: string;
    body?: unknown;
    rawBody?: string;
    env?: Env;
    headers?: Record<string, string>;
  } = {},
): Promise<CallResult> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.sub !== undefined) headers['x-test-sub'] = opts.sub;
  let body: string | Uint8Array | undefined;
  if (opts.body instanceof Uint8Array) {
    // A file (the trip cover): sent as it is, as a WebP unless the caller says otherwise.
    body = opts.body;
    headers['Content-Type'] ??= 'image/webp';
  } else if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    headers['Content-Type'] = 'application/json';
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await app.request(path, { method, headers, body }, opts.env ?? testEnv());
  const text = await res.text();
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = { raw: text };
  }
  // Every error of every route test is checked against the error contract (RFC 9457 phase 0, docs/api/README.md):
  // a route that answers an error without problem() fails the test that reaches it.
  if (res.status >= 400 && isProblemPath(path)) {
    const wrong = problemViolations(res.status, res.headers, parsed);
    if (wrong.length > 0) throw new Error(`${method} ${path} answered ${res.status} that breaks the error contract: ${wrong.join('; ')}`);
  }
  // Every answer is also checked against the OpenAPI document (ficha 08): its status and problem code are listed for
  // the route, and a success body is exactly what its zod schema describes (test-utils/response-contract.ts).
  const undocumented = responseViolations({ method, path, status: res.status, headers: res.headers, body: parsed, env: opts.env ?? testEnv() });
  if (undocumented.length > 0) throw new Error(`${method} ${path} answered ${res.status} that the OpenAPI document does not describe: ${undocumented.join(' | ')}`);
  return { status: res.status, body: parsed, headers: res.headers };
}

/** Every row of every app table — compare before/after to prove "no write". */
export async function snapshotDb(): Promise<string> {
  const tables = ['users', 'trips', 'destinations', 'hotels', 'days', 'activities', 'bank_places', 'transits', 'email_otp_codes', 'trip_collaborators', 'invitation_blocks'];
  const parts: unknown[] = [];
  for (const t of tables) {
    const { rows } = await testPool().query(`SELECT * FROM ${t} ORDER BY id`);
    parts.push(rows);
  }
  return JSON.stringify(parts);
}
