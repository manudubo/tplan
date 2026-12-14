import { Hono, type Context } from 'hono';
import { ipKey, normaliseIp } from '../middleware/client-ip';
import { rateLimit, type RateLimitPolicy } from '../middleware/rate-limit';
import type { Env } from '../types';
import { problem } from '../http/problem';

/**
 * Per-IP sign-up throttle (REG-06), asked by the reverse proxy.
 *
 * Keycloak has no limit on its registration form, so Caddy calls this endpoint
 * (`forward_auth`) before it passes a POST to `.../login-actions/registration`
 * on to Keycloak. 2xx = go on; 429 = the proxy answers the browser with this
 * response (Retry-After + a short body) and Keycloak never sees the request.
 *
 * It lives under /internal, NOT /api: the proxy publishes only /api/* and
 * /auth/*, so the internet cannot reach it. For that reason the client address
 * comes from a header the proxy sets itself (`X-Signup-Client`, overwritten
 * from Caddy's trusted-proxy resolution), not from X-Forwarded-For hop counting.
 *
 *  SIGNUP_THROTTLE_LIMIT       attempts per window and address (default 10; 0 = off)
 *  SIGNUP_THROTTLE_WINDOW_MIN  window in minutes (default 15)
 *
 * Sliding window (see rate-limit.ts), so a blocked address recovers gradually
 * and never waits longer than one window. IPv6 counts per /64. The counter is
 * in memory: a backend restart forgets it (generous, never a lock-out).
 */
export const SIGNUP_THROTTLE_HEADER = 'x-signup-client';
export const DEFAULT_SIGNUP_LIMIT = 10;
export const DEFAULT_SIGNUP_WINDOW_MIN = 15;

/** Bad values fall back to the defaults here; node/config.ts refuses them at boot. */
export function signupThrottleSettings(
  env: Pick<Env, 'SIGNUP_THROTTLE_LIMIT' | 'SIGNUP_THROTTLE_WINDOW_MIN'> | undefined,
): { limit: number; windowMin: number } {
  const num = (raw: string | undefined, fallback: number, min: number, max: number) => {
    const v = raw?.trim();
    if (!v || !/^\d+$/.test(v)) return fallback;
    const n = Number(v);
    return n < min || n > max ? fallback : n;
  };
  return {
    limit: num(env?.SIGNUP_THROTTLE_LIMIT, DEFAULT_SIGNUP_LIMIT, 0, 1000),
    windowMin: num(env?.SIGNUP_THROTTLE_WINDOW_MIN, DEFAULT_SIGNUP_WINDOW_MIN, 1, 1440),
  };
}

const signupClient = (c: Context): string | null => {
  const ip = normaliseIp(c.req.header(SIGNUP_THROTTLE_HEADER));
  return ip ? `ip:${ipKey(ip)}` : null;
};

const allowed = (c: Context) => {
  c.header('Cache-Control', 'no-store');
  return c.body(null, 204);
};

const gate = new Hono<{ Bindings: Env }>();

// forward_auth sends GET whatever the original method was.
gate.all('/signup-gate', async (c): Promise<Response> => {
  const { limit, windowMin } = signupThrottleSettings(c.env);
  if (limit === 0) return allowed(c);
  // The proxy always sets the header. Without it the call did not come through
  // the proxy config: fail loudly instead of sharing one bucket for everyone.
  if (!signupClient(c)) return problem(c, 400, 'missing_client_address');
  const policy: RateLimitPolicy = { name: 'signup-ip', limit, windowMs: windowMin * 60_000, key: signupClient };
  const res = await rateLimit(policy)(c, async () => {});
  if (!res) return allowed(c);
  // The browser shows this body (a form POST), so plain text, not the API's JSON.
  const retry = Number(res.headers.get('Retry-After') ?? windowMin * 60);
  return c.text(
    `Too many sign-up attempts from your network. Please try again in ${Math.max(1, Math.ceil(retry / 60))} minute(s).\n`,
    429,
    { 'Retry-After': String(retry), 'Cache-Control': 'no-store' },
  );
});

export default gate;
