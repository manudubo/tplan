import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { zValidator } from '../validation/validator';
import { dbMiddleware } from '../middleware/db';
import { POLICIES, rateLimit } from '../middleware/rate-limit';
import { clientErrors, CLIENT_ERROR_KINDS } from '../db/schema';
import { MAX_MESSAGE, MAX_STACK, sanitizePath, sanitizeText } from '../observability/client-errors';
import type { ContextVariables, Env } from '../types';
import { problem } from '../http/problem';

/**
 * POST /api/client-errors (CLIENTERR-01): uncaught browser errors, so the owner learns about a broken page
 * without asking anyone to open the console.
 *
 * Deliberately unauthenticated (an error can happen before sign-in, or because of it) and therefore small:
 *  - rate limited per IP and with a global ceiling per hour, so the table cannot be grown at will;
 *  - 8 KB body cap, and a CLOSED schema: any field beyond the four below is a 422, so a client cannot
 *    smuggle in a URL with a query, a user agent, a token or an e-mail as an extra field;
 *  - no cookie and no Authorization header is read, set or stored; the response carries no Set-Cookie;
 *  - the text is cut and scrubbed on the server (observability/client-errors.ts), whatever the client did;
 *  - nothing identifies the sender: no actor, no IP, no user agent.
 * Answers 204 with an empty body; the reporter never reads it.
 */
const MAX_BODY_BYTES = 8 * 1024;

/** Closed: unknown keys are rejected, not ignored. The limits are generous; the server clips what it keeps. */
export const ClientErrorSchema = z
  .object({
    kind: z.enum(CLIENT_ERROR_KINDS),
    message: z.string().max(2000),
    stack: z.string().max(8000).optional(),
    path: z.string().min(1).max(500),
  })
  .strict();

const clientErrorsRoute = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

clientErrorsRoute.post(
  '/',
  rateLimit(POLICIES.clientErrorsPerIp, POLICIES.clientErrorsGlobal),
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    onError: (c) => problem(c, 413, 'payload_too_large', { error: 'Payload too large' }),
  }),
  zValidator('json', ClientErrorSchema),
  dbMiddleware,
  async (c) => {
    const body = c.req.valid('json');
    await c.get('db').insert(clientErrors).values({
      kind: body.kind,
      message: sanitizeText(body.message, MAX_MESSAGE),
      stack: body.stack === undefined ? null : sanitizeText(body.stack, MAX_STACK),
      path: sanitizePath(body.path),
    });
    c.header('Cache-Control', 'no-store');
    return c.body(null, 204);
  },
);

export default clientErrorsRoute;
