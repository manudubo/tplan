import type { Page, Route } from '@playwright/test';

/**
 * Runs the route handlers of a fake (mockTripStore, mockBudget, ...) in Node, without a browser: a stand-in for the
 * two things the fakes use of a Playwright page, `page.route(url, handler)` and the Route they are handed. Used where
 * the point is what a fake ANSWERS, not what a page does with it (fake-preconditions.spec.ts, QA-01), so the check
 * also runs where no browser is installed.
 *
 * Same order as Playwright: the route registered last is tried first, and `fallback()` hands the request to the next
 * one. Header names reach the handler in lower case, like `request.headers()`.
 */

export interface ShimAnswer { status: number; headers: Record<string, string>; body: unknown }

type Handler = (route: Route) => unknown;
type Matcher = string | RegExp | ((url: URL) => boolean);

/** Playwright's glob: `**` any characters, `*` any but `/`, `?` one character. */
function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '*' && glob[i + 1] === '*') { out += '.*'; i++; continue; }
    if (ch === '*') { out += '[^/]*'; continue; }
    if (ch === '?') { out += '.'; continue; }
    out += /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
  }
  return new RegExp(`^${out}$`);
}

function matches(m: Matcher, url: string): boolean {
  if (typeof m === 'function') return m(new URL(url));
  if (m instanceof RegExp) return m.test(url);
  return globToRegExp(m).test(url);
}

export function routeShim(): { page: Page; fetch: (method: string, url: string, init?: { headers?: Record<string, string>; body?: unknown }) => Promise<ShimAnswer> } {
  const handlers: Array<{ match: Matcher; handler: Handler }> = [];
  const page = {
    route: async (match: Matcher, handler: Handler) => { handlers.unshift({ match, handler }); },
  } as unknown as Page;

  async function fetch(method: string, url: string, init: { headers?: Record<string, string>; body?: unknown } = {}): Promise<ShimAnswer> {
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const raw = init.body === undefined ? null : JSON.stringify(init.body);
    if (raw !== null) headers['content-type'] ??= 'application/json';
    const request = {
      url: () => url,
      method: () => method,
      headers: () => ({ ...headers }),
      postData: () => raw,
      postDataBuffer: () => (raw === null ? null : Buffer.from(raw)),
      postDataJSON: () => (raw === null ? null : JSON.parse(raw)),
    };
    for (const { match, handler } of handlers.filter((h) => matches(h.match, url))) {
      let answer: ShimAnswer | null = null;
      let passed = false;
      const route = {
        request: () => request,
        fulfill: async (o: { status?: number; contentType?: string; headers?: Record<string, string>; body?: string | Buffer }) => {
          const text = o.body === undefined ? '' : o.body.toString();
          let body: unknown = text;
          try { body = JSON.parse(text); } catch { /* not JSON */ }
          const h = Object.fromEntries(Object.entries(o.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
          if (o.contentType) h['content-type'] = o.contentType;
          answer = { status: o.status ?? 200, headers: h, body };
        },
        abort: async () => { throw new Error(`${method} ${url}: the fake aborted the request (network error)`); },
        fallback: async () => { passed = true; },
        continue: async () => { throw new Error(`${method} ${url}: the fake let the request through to the network`); },
      } as unknown as Route;
      await handler(route);
      if (answer) return answer;
      if (!passed) throw new Error(`${method} ${url}: the handler neither fulfilled nor fell back`);
    }
    throw new Error(`${method} ${url}: no fake route matches`);
  }

  return { page, fetch };
}
