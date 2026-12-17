import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { zValidator } from '../validation/validator';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import { log } from '../observability/logger';
import type { ContextVariables, Env } from '../types';
import { problem } from '../http/problem';

/**
 * POST /api/web-vitals: field Web Vitals from a sample of real page loads (docs/practices/web-vitals-budgets.md, "Baliza de
 * Web Vitals de campo"). The lab budgets in CI say whether a change made a page slower on an emulated phone; this says how
 * fast the pages are on the phones people use. Off twice: the frontend sends nothing unless it was built with
 * VITE_WEB_VITALS_BEACON, and this route answers the plain 404 unless WEB_VITALS_BEACON_ENABLED is "true" or "1".
 *
 * Privacy, by construction (the CLIENTERR-01 rules, narrower):
 *  - a CLOSED schema of a page KIND from a fixed list, a navigation type from a fixed list and five bounded numbers. No
 *    path, URL, query, user agent, screen size, connection, user, trip or session: there is no field that could carry one,
 *    and an extra field is a 422;
 *  - nothing identifies the sender: no cookie or Authorization header is read, set or kept, the IP is used only by the rate
 *    limiter's in-memory counter;
 *  - nothing is stored in the database (no table, no migration): each accepted sample is one structured log line
 *    (`webvitals.sample`), which the self-hosted logs keep with their own rotation. Aggregating them is a log query.
 * Limits: 1 KB body, per IP and global hourly ceilings, so the log cannot be flooded. Answers 204 with an empty body.
 */

export const WEB_VITALS_FLAG = 'WEB_VITALS_BEACON_ENABLED';

/** The page kinds the frontend may report (frontend/src/modules/webVitalsBeacon.ts PAGE_KINDS keeps the same list). */
export const WEB_VITALS_PAGES = ['landing', 'dashboard', 'trip', 'trip-edit', 'profile', 'city', 'account', 'other'] as const;
/** PerformanceNavigationTiming.type, with back_forward spelled with a dash, plus "other". */
export const WEB_VITALS_NAV = ['navigate', 'reload', 'back-forward', 'prerender', 'other'] as const;

/** One minute is far beyond any real LCP, FCP, TTFB or interaction; anything larger is a broken clock, not a sample. */
const MAX_MS = 60_000;
const ms = z.number().int().min(0).max(MAX_MS);

export const WebVitalsSchema = z
  .object({
    page: z.enum(WEB_VITALS_PAGES),
    nav: z.enum(WEB_VITALS_NAV),
    lcp: ms.optional(),
    fcp: ms.optional(),
    ttfb: ms.optional(),
    inp: ms.optional(),
    cls: z.number().min(0).max(10).optional(),
  })
  .strict();

export function webVitalsBeaconEnabled(env: { WEB_VITALS_BEACON_ENABLED?: string | undefined } | undefined): boolean {
  const v = env?.WEB_VITALS_BEACON_ENABLED?.trim().toLowerCase();
  return v === 'true' || v === '1';
}

const MAX_BODY_BYTES = 1024;

const webVitalsRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

// Off: the same answer as app.notFound, before anything else runs (no rate limit bucket, no parsing).
webVitalsRoute.use('*', async (c, next) => {
  if (!webVitalsBeaconEnabled(c.env)) return problem(c, 404, 'not_found', { error: 'Not found' });
  await next();
});

webVitalsRoute.post(
  '/',
  rateLimit(POLICIES.webVitalsPerIp, POLICIES.webVitalsGlobal),
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => problem(c, 413, 'payload_too_large', { error: 'Payload too large' }),
  }),
  zValidator('json', WebVitalsSchema),
  (c) => {
    const s = c.req.valid('json');
    // Only the closed fields, rebuilt one by one: never the parsed object as it came.
    if (s.lcp !== undefined || s.fcp !== undefined || s.ttfb !== undefined || s.inp !== undefined || s.cls !== undefined) {
      log.info('webvitals.sample', {
        page: s.page,
        nav: s.nav,
        ...(s.lcp !== undefined ? { lcp: s.lcp } : {}),
        ...(s.fcp !== undefined ? { fcp: s.fcp } : {}),
        ...(s.ttfb !== undefined ? { ttfb: s.ttfb } : {}),
        ...(s.inp !== undefined ? { inp: s.inp } : {}),
        ...(s.cls !== undefined ? { cls: Math.round(s.cls * 10000) / 10000 } : {}),
      });
    }
    c.header('Cache-Control', 'no-store');
    return c.body(null, 204);
  },
);

export default webVitalsRoute;
