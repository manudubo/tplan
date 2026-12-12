import { PROBLEM_CONTENT_TYPE, PROBLEM_TYPE_BASE } from '../http/problem';

/**
 * The error contract of the API (RFC 9457 phase 0, docs/api/README.md), as a list of what is wrong with one answer:
 * empty when it is a problem with every RFC member and every legacy member the frontend reads.
 *
 *  - `Content-Type: application/problem+json`
 *  - `type` (one of ours), `title`, `detail` strings, `status` equal to the HTTP status, `instance` a path when present
 *  - legacy: `success: false`, `error` and `code` strings, `issues` an array on a 422, `retryAfter` a number when the
 *    answer has a Retry-After header
 */
export function problemViolations(status: number, headers: Headers, body: unknown): string[] {
  const out: string[] = [];
  const type = headers.get('content-type') ?? '';
  if (!type.startsWith(PROBLEM_CONTENT_TYPE)) out.push(`content-type is "${type}", not ${PROBLEM_CONTENT_TYPE}`);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [...out, 'body is not a JSON object'];
  const b = body as Record<string, unknown>;
  const str = (k: string) => {
    if (typeof b[k] !== 'string' || (b[k] as string).length === 0) out.push(`"${k}" is not a non-empty string`);
  };
  str('type');
  if (typeof b['type'] === 'string' && !b['type'].startsWith(PROBLEM_TYPE_BASE)) out.push(`"type" ${b['type']} is not one of ours`);
  str('title');
  str('detail');
  if (b['status'] !== status) out.push(`"status" is ${JSON.stringify(b['status'])}, the answer is ${status}`);
  if ('instance' in b && (typeof b['instance'] !== 'string' || !b['instance'].startsWith('/'))) out.push('"instance" is not a path');
  if (b['success'] !== false) out.push('legacy "success" is not false');
  str('error');
  str('code');
  if (status === 422 && !Array.isArray(b['issues'])) out.push('a 422 without the legacy "issues" array');
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null && b['retryAfter'] !== Number(retryAfter)) out.push(`legacy "retryAfter" is not the Retry-After header (${retryAfter})`);
  return out;
}

/**
 * Paths whose errors are not problems, by design (docs/api/README.md): the health probes answer `{ status, code }` for
 * monitors, and the proxy's sign-up gate (/internal) answers its 429 as text the browser shows.
 */
export function isProblemPath(path: string): boolean {
  const p = path.split('?')[0]!;
  return p !== '/' && !/^\/api\/health(\/|$)/.test(p) && !p.startsWith('/internal/');
}
