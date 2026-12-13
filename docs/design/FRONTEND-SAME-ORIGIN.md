# Frontend on the same origin as the API and Keycloak (HOST-FE-01)

Phase 1 of the session architecture decision: hosting only. No backend-for-frontend, tokens stay in
memory, keycloak-js stays.

## Problem

The app on GitHub Pages is cross-origin to Keycloak. keycloak-js `check-sso` loads a hidden Keycloak
iframe; browsers that partition or block third-party cookies (Safari/ITP and others) give that iframe
no session cookie, so each page load of the multi-page site re-establishes the session. That is the
"checking your session" notice on every navigation and the mobile login loop of
`docs/audits/mobile-session-passkey-2026-10-19.md`. `docs/design/SESSION-MANAGEMENT.md` has the
recovery logic that papers over it; this removes the cause.

## Change

`FRONTEND_MODE=selfhost` (default `pages`): Caddy serves the Vite build at `https://PUBLIC_HOST/`,
next to `/api` and `/auth`, behind the same Tailscale Funnel. Frontend, API and Keycloak are one origin:
the check-sso iframe and the silent redirect are first-party, and there is no CORS between app and API.
How to enable and roll back: `docs/SELF-HOSTING.md` "Hosting the frontend on this server".

Moving parts:

| Piece | Where |
|-------|-------|
| Build base and URLs | `frontend/build/basePath.ts` (`VITE_BASE`, default `/tplan/`), `frontend/src/config/configUrl.ts` (root-relative `/api`, `/auth` resolved against `window.location.origin`) |
| Image | `deploy/selfhost/frontend/Dockerfile` (target `proxy` = Caddy + `/srv/frontend`), `docker-compose.frontend.yml` (read only in selfhost mode) |
| Serving rules | `deploy/selfhost/caddy/frontend-selfhost.caddy`, picked by `FRONTEND_MODE` in `single-host.Caddyfile` |
| Realm | `terraform/keycloak` `extra_app_urls`; `derive_frontend` in `scripts/lib/common.sh` |
| Service worker | `frontend/public/sw.js` never touches same-origin `/api` and `/auth` |

## Security delta

- **CSP.** The page policy is unchanged and still a per-page `<meta>` (inline-script hashes). With
  `/api` and `/auth` relative, `connect-src` and `frame-src` need only `'self'`; no origin of ours is
  listed, no localhost default leaks in. Open-Meteo and the other third-party entries are as before.
  New: the proxy adds a header policy with `frame-ancestors 'none'` (`'self'` for
  `silent-check-sso.html`, which the app frames), `base-uri`, `form-action`, `object-src 'none'`, plus
  `X-Frame-Options`. Browsers enforce every policy they receive, so the header can only tighten the
  meta. This closes the clickjacking gap that GitHub Pages (no custom headers) could not.
  Other headers: `nosniff`, `Referrer-Policy: strict-origin-when-cross-origin` (OSM tiles need a
  referrer), minimal `Permissions-Policy`, HSTS identical to the API's for this host.
- **Same origin means shared fate.** A script injected into a page now runs on the origin that also
  serves `/auth` and `/api`. Tokens were already only in memory and the API is bearer-authenticated,
  so what an XSS can do is the same as on Pages (call the API while the page lives); what changes is
  that Keycloak's own cookies are on the same site. Those are scoped to `/auth/realms/<realm>/` and
  `HttpOnly`, so page script cannot read them. The CSP without `unsafe-inline` for scripts is the
  main defence and is unchanged.
- **CSRF.** Unaffected: the API authenticates with `Authorization: Bearer`, never a cookie, so a
  cross-site request carries nothing. CORS is no longer involved for the app's own origin; the
  allow-list stays exact (the old Pages origin while it is kept, nothing wildcard).
- **Cookies.** The app's only cookie (`pnk_<sub>`, passkey nudge) is `Path=/` under base `/`, so it is
  also sent to `/api` and `/auth`. It holds a flag, not a secret; the backend and Keycloak ignore it.
- **Service worker.** With scope `/` the worker would see Keycloak's login pages and the check-sso
  iframe. It now returns early for same-origin `/api` and `/auth`, so login forms (one-time codes) and
  anonymous API reads are never cached or served offline. Offline behaviour for the app shell is
  unchanged.
- **Open redirects / return-to.** A remembered post-login target under `/api` or `/auth` is refused
  (with base `/` they are on the app's origin but are not app pages).
- **Exposure.** Funnel exposes the site publicly, as it already did `/api` and `/auth`. The admin
  console and the master realm stay blocked (404) and the sign-up gate and rate limits are untouched:
  the frontend is only the lowest-priority handle, after them.
- **Realm.** Only exact redirect URIs per page and per site, exact post-logout URIs and exact web
  origins; no wildcard (guards and tests in `terraform/keycloak/tests/frontend-origins.tftest.hcl`).
- **Availability.** The frontend now shares the server's uptime with the API (GitHub Pages was
  independent). The static files are in the proxy image, so serving them needs no other container.

## Not done here

- Real-stack run on one origin. `scripts/ci/local-real-stack.sh` and `keycloak-flow.sh` run Keycloak
  at `/` on its own port and the frontend on `:5173`. A variant that serves the built frontend and
  Keycloak under `/auth` through Caddy on one origin is the next step (see `.planning`, HOST-FE-01);
  until then the same-origin session behaviour is proven by the real-Caddy and mocked suites, and
  only a real `deploy.sh` plus a phone proves it end to end.
- Backend-for-frontend, cookie sessions, token storage changes: later phases.
