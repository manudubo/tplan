import { Hono } from 'hono';
import type { Env, ContextVariables } from '../types';
import health from './health';
import usersRoute from './users';
import tripsRoute from './trips';
import publicRoute from './public';
import authRoute from './auth';
import recoveryRoute from './recovery';
import passwordChangeRoute from './password-change';
import geocodeRoute from './geocode';
import suggestionsRoute from './suggestions';
import cityFeedRoute, { demoCityFeed } from './city-feed';
import clientErrorsRoute from './client-errors';
import calendarRoute from './calendar';
import agentRoute from './agent';
import nearbyRoute from './nearby';
import webVitalsRoute from './web-vitals';
import { isDevelopment } from '../config/environment';

/**
 * Aggregates all API routes and mounts them under their respective prefixes.
 * Import this into the main app and mount it at `/api`.
 */
const routes = new Hono<{ Bindings: Env; Variables: ContextVariables }>();

routes.route('/health', health);
routes.route('/users', usersRoute);
routes.route('/trips', tripsRoute);

// News and events of the demo city pages (P-03): anonymous, fixed cities. Mounted BEFORE publicRoute, whose
// middleware (use '*': rate limit and a database connection) would otherwise run for this path too.
routes.route('/public/city-feed', demoCityFeed);

// Public routes — no authentication middleware applied here.
// Individual route handlers are responsible for not requiring auth.
routes.route('/public', publicRoute);

// Account recovery is unauthenticated. It is mounted BEFORE authRoute, whose
// authMiddleware (use '*') would otherwise answer 401 for these paths.
routes.route('/auth/recovery', recoveryRoute);
// Signed-in password change: authenticated by its own middleware chain, mounted before
// authRoute for the same reason (and so authRoute's per-path rules do not apply twice).
routes.route('/auth/password-change', passwordChangeRoute);
routes.route('/auth', authRoute);

// Nominatim proxy for the trip editor (SEC-18), authenticated.
routes.route('/geocode', geocodeRoute);

// F5: Wikidata-backed tourist attraction suggestions near a coordinate.
routes.route('/suggestions', suggestionsRoute);

// News and events headlines for a trip city (Google News RSS, fetched server-side).
routes.route('/city-feed', cityFeedRoute);

// Uncaught browser errors (CLIENTERR-01): unauthenticated, rate limited, closed schema.
routes.route('/client-errors', clientErrorsRoute);

// Field Web Vitals from a sample of page loads: unauthenticated, closed schema, logged only; 404 unless
// WEB_VITALS_BEACON_ENABLED (docs/practices/web-vitals-budgets.md).
routes.route('/web-vitals', webVitalsRoute);

// Private calendar subscription feed (EXPORT-02): the token in the path is the only credential, so there is
// no authMiddleware here, by design (Google, Apple and Outlook send no Authorization header).
routes.route('/calendar', calendarRoute);

// The planner agent (item 15), off unless AI_AGENT_ENABLED: then every path under /agent is the plain 404.
routes.route('/agent', agentRoute);

// Places near the hotel (roadmap ficha 07), off unless PLACES_NEARBY_ENABLED: then every path under /nearby is the plain 404.
routes.route('/nearby', nearbyRoute);

// The OpenAPI document of this API (BE-08, docs/api/README.md), built from the code on each request. Development only:
// anywhere else it is the same 404 as a route that does not exist. Loaded on demand, so no other request pays for it.
routes.get('/openapi.json', async (c) => {
  if (!isDevelopment(c.env)) return c.notFound();
  const { buildOpenApiDocument } = await import('../openapi/document');
  c.header('Cache-Control', 'no-store');
  return c.json(buildOpenApiDocument());
});

export default routes;
