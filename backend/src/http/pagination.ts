import type { Context } from 'hono';
import { problem } from './problem';
import { apiStatusV2 } from './status-v2';

// BE-08 point 8 (docs/api/status-codes-transition.md): optional pagination of the lists that can grow without a small cap
// (the trips of an account, the trips shared with it, the expenses of a trip). Behind API_STATUS_V2 like the other
// changes of the plan, and opt-in on top: without `limit` and `cursor` a list answers everything, in the order of
// before, flag or no flag.
//
//   ?limit=N            the first N rows (1..MAX_PAGE_LIMIT)
//   ?cursor=C[&limit=N] the rows after the last one of the previous page (limit defaults to DEFAULT_PAGE_LIMIT)
//
// A page answers `next_cursor` in the envelope (null on the last page) and, when there is a next page,
// `Link: <path?limit=N&cursor=C>; rel="next"` (RFC 8288). The cursor is opaque to clients: the sort key and the id of the
// last row returned (keyset), so a row added or removed between two pages neither repeats nor skips another one.

export const MAX_PAGE_LIMIT = 100;
export const DEFAULT_PAGE_LIMIT = 50;

/** Where a row sits in its list: the sort time and the id that breaks ties. */
export interface PageKey {
  at: number;
  id: number;
}

export type PageRequest = { kind: 'all' } | { kind: 'page'; limit: number; after: PageKey | null };

export function encodeCursor(key: PageKey): string {
  return Buffer.from(JSON.stringify([key.at, key.id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): PageKey | null {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(cursor)) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown;
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [at, id] = value as unknown[];
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(id) || (id as number) < 1) return null;
    return { at: at as number, id: id as number };
  } catch {
    return null;
  }
}

function invalid(c: Context, path: 'limit' | 'cursor', message: string): Response {
  return problem(c, 422, 'validation_error', {
    error: 'Validation failed',
    extensions: { issues: [{ path, code: path === 'limit' ? 'invalid_limit' : 'invalid_cursor', message }] },
  });
}

/** What the request asks for, or the 422 to answer. Without API_STATUS_V2 the parameters are ignored, as before. */
export function readPage(c: Context): PageRequest | Response {
  if (!apiStatusV2(c.env as { API_STATUS_V2?: string } | undefined)) return { kind: 'all' };
  const limitRaw = c.req.query('limit');
  const cursorRaw = c.req.query('cursor');
  if (limitRaw === undefined && cursorRaw === undefined) return { kind: 'all' };
  let limit = DEFAULT_PAGE_LIMIT;
  if (limitRaw !== undefined) {
    if (!/^\d{1,4}$/.test(limitRaw) || Number(limitRaw) < 1 || Number(limitRaw) > MAX_PAGE_LIMIT) {
      return invalid(c, 'limit', `must be a whole number from 1 to ${MAX_PAGE_LIMIT}`);
    }
    limit = Number(limitRaw);
  }
  let after: PageKey | null = null;
  if (cursorRaw !== undefined) {
    after = decodeCursor(cursorRaw);
    if (after === null) return invalid(c, 'cursor', 'must be the next_cursor of a previous page');
  }
  return { kind: 'page', limit, after };
}

/**
 * One page of `rows`, which must already be in list order (`newestFirst`: time descending, else ascending; ties by id
 * in the same direction). `keyOf` gives each row's key.
 */
export function slicePage<T>(rows: readonly T[], keyOf: (row: T) => PageKey, req: { limit: number; after: PageKey | null }, newestFirst: boolean): { page: T[]; next: PageKey | null } {
  const sign = newestFirst ? -1 : 1;
  const comesAfter = (k: PageKey, cursor: PageKey) => (k.at !== cursor.at ? sign * (k.at - cursor.at) > 0 : sign * (k.id - cursor.id) > 0);
  const rest = req.after === null ? rows : rows.filter((r) => comesAfter(keyOf(r), req.after!));
  const page = rest.slice(0, req.limit);
  const next = rest.length > req.limit ? keyOf(page[page.length - 1]!) : null;
  return { page, next };
}

/** Sort rows in list order by their keys (the order a page is cut from). */
export function sortForPages<T>(rows: readonly T[], keyOf: (row: T) => PageKey, newestFirst: boolean): T[] {
  const sign = newestFirst ? -1 : 1;
  return [...rows].sort((a, b) => {
    const ka = keyOf(a);
    const kb = keyOf(b);
    return ka.at !== kb.at ? sign * (ka.at - kb.at) : sign * (ka.id - kb.id);
  });
}

/** Answer a page: the rows, `next_cursor`, and a `Link rel="next"` to the next page when there is one. */
export function sendPage<T>(c: Context, page: T[], next: PageKey | null, limit: number): Response {
  const cursor = next === null ? null : encodeCursor(next);
  if (cursor !== null) c.header('Link', `<${c.req.path}?limit=${limit}&cursor=${cursor}>; rel="next"`);
  return c.json({ success: true, data: page, next_cursor: cursor });
}

/** The key of a row that has `created_at` and `id`. */
export function createdKey(row: { created_at: Date | string; id: number }): PageKey {
  return { at: new Date(row.created_at).getTime(), id: row.id };
}
