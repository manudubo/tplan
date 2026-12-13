# Test fidelity: every e2e fake is pinned to the real thing

Most Playwright specs run against **fakes** (a stub Keycloak, a stub backend, snapshots of Keycloak
pages, a stub Open-Meteo). A fake is only trustworthy if it answers what the real service answers,
so each fake is tied to the real Keycloak 26.6.1 / backend by three links:

```
real service  ==  contracts/*.json  ==  fake
   (A) contract-*.spec.ts       (B) fake-fidelity.spec.ts + the fake builds its answers from the file
```

* **(A) Contract specs** call the **real** Keycloak (realm applied from `terraform/keycloak`) and the
  **real** backend (Hono + Postgres, `REQUIRE_VERIFIED_EMAIL=true`, real Keycloak tokens) and assert
  the facts recorded in `contracts/idp-fidelity.json` / `contracts/api-fidelity.json` (and, for the
  e-mail code flows, the pre-existing `contracts/auth-flows.json`). They run in the `idp-flow` job of
  `.github/workflows/keycloak-flow.yml` (step "Run contract specs against the real stack").
  Locally without the stack every test is `fixme`; with `CI_KEYCLOAK=1 CI_BACKEND=1` a missing
  precondition **fails**.
* **(B) Fake fidelity** (`tests/e2e/fake-fidelity.spec.ts`, no stack needed, part of the normal e2e
  job) drives each fake and asserts the same JSON. The fakes do not hold their own copy of a fact:
  they build answers from `tests/e2e/fixtures/contracts.ts` (error envelopes, token claims, authorize
  fragments, row builders in `fixtures/apiRows.ts`).
* If the backend or Keycloak changes, (A) fails; the fix is to update the JSON; then (B) fails until
  the fake follows. If someone edits a fake alone, (B) fails. There is no silent drift in either
  direction FOR THE SCENARIOS THE CONTRACTS COVER. Outside them a fake used to answer 200 to anything
  (a POST to an invented route, a DELETE the backend has no route for): that gap is closed by
  `fixtures/unmodelled.ts`. A request the API fakes (`mockApi`, `mockTripStore`, `mockAuthFlows`) do not
  model now answers **599 `mock_unmodelled`**, is recorded in `calls.violations` / `store.violations` and
  fails the running test (soft assertion) unless the spec passes `allowUnmodelled: true`.
  `fake-strictness.spec.ts` pins this. To use a new route in a spec, model it in the fake (verb, status
  and envelope from `contracts/api-fidelity.json`); the exact status for an unknown route or verb comes
  from the real server, never from the mock. Not covered yet: the Keycloak fakes (`mockKeycloak`,
  `mockSessionIdp`) still answer a generic `{}` for realm URLs they do not know.

## What a contract run does

`contract-idp.spec.ts` signs a throwaway user in through the browser flow, exchanges the code with
PKCE (real tokens and real SSO cookies), then probes the token, authorize, logout and account
endpoints with `prompt=none`, refresh, logout and admin-ended sessions. `contract-api.spec.ts` takes
real access tokens for a verified user, an unverified user and an expired token (realm access-token
lifespan shortened to 1 s for one sign-in, then restored), and walks trips, destinations, hotel,
days, activities, ownership, public sharing and the 429 limit.

Run locally (no Docker; what was used while writing this): start Keycloak with `kc.sh start-dev`,
apply `terraform/keycloak` the way `scripts/ci/keycloak-flow.sh apply` does, start Postgres 16 and the
backend as `scripts/ci/registration-stack.sh` does, then

```bash
cd tests
set -a; . "$KC_WORK/e2e.env"; set +a
E2E_API_URL=http://localhost:8787 CI_KEYCLOAK=1 CI_BACKEND=1 SKIP_REAL_AUTH=true PW_NO_WEBSERVER=1 \
  npx playwright test e2e/contract-idp.spec.ts e2e/contract-api.spec.ts e2e/contract-theme-snapshots.spec.ts \
  e2e/contract-openmeteo.spec.ts --project=chromium --workers=1 --retries=0
# the redirect URI is only observed, the app need not be served; other origin: E2E_APP_ORIGIN
```

## Findings: where a fake DISAGREED with reality (fixed)

| # | Fake | Fake said | Real says | Fix |
|---|------|-----------|-----------|-----|
| 1 | `mockApi` (and the other trip fakes) | trip coordinates are JSON **numbers** (`lat: 35.6762`) | Postgres `numeric` comes back as a **string** (`"35.6762"`) | all trip fakes build rows with `apiRows.ts` (strings), `fake-fidelity.spec.ts` checks every exported fixture trip |
| 2 | `mockApi` | 422 body `{success:false,error:'validation_error'}` | `{success:false,error:'Validation failed',code:'validation_error',issues:[{path,message}]}` | `validationFailure()` from the contract |
| 3 | `mockApi`, `qa-followup` `fakeApi` | 401 body `{success:false,code:'unauthorized'}` | `{success:false,error:'Missing or invalid Authorization header'}`, or `{error:'invalid_token'}` + `WWW-Authenticate` for a refused token | `apiError('unauthorizedMissing' / 'unauthorizedInvalid')` |
| 4 | `mockApi` | 404 body `{error:'not_found'}` | `{success:false,error:'Trip not found'}` (and `Hotel not found` + `code:'hotel_not_found'`) | contract errors |
| 5 | `mockApi`, `mockTripStore` | DELETE and reorder answered **204** | **200** `{success:true,message:'Trip deleted'}` / reorder 200 with the activity rows | statuses and messages from the contract |
| 6 | `mockApi` | list (`GET /trips`) returned trips **with** `destinations`; create/PATCH returned the full tree | the list returns trip rows plus the card summary (finding 17); create and PATCH return the bare trip row; only `GET /trips/:id` carries the tree | `toTripListItem()`, `asListRow()`; nested writes answer one real-shaped row per call, PATCH merges into the stored row |
| 7 | `mockApi` | `GET /users/me` answered 403 `email_not_verified` for an unverified account | `/users/me` (and the e-mail verification endpoints) stay open so sign-up can finish | `/users/me` exempt; first GET is **201** (account provisioned), later 200, as the backend does |
| 8 | `mockApi` | `/public/trips/<digits>` served the trip; a UUID slug fell through to `data: []` | public trips are fetched by **UUID slug**; a non-UUID is `400 Invalid slug`, unknown/private `404 Trip not found`, no `user_id` in the body | slug route, UUID check, `publicTripShape` |
| 9 | trip builders (`mockTripView`, `mockTripStore`, `mobileScreens`, `demoTrip`, `mockSearchTrips`) | rows missing `created_at`, `*_id` parents, `time`, `url`; `hotel` absent; `public_slug: null` or `'a1b2c3d4-japan'`; ids like `trip-spring` | every column present, `hotel: null` when none, `public_slug` a UUID, integer ids (a non-numeric id is a `400 Invalid trip id` on the real backend) | rebuilt on `apiRows.ts`; specs that hard-coded the old slugs/ids updated |
| 10 | `mockAuthFlows` | wrong code answered `{code:'invalid_code', attemptsLeft:n}` so the UI said "**Attempts left: 4**" | `{success:false,error:'invalid_code'}`, **never** an attempts counter | answers come from `contracts/auth-flows.json`; `registration-ui.spec.ts` / `registration-ui-a11y.spec.ts` now assert the message real users see |
| 11 | `registration-ui.spec.ts` overrides | confirm failures `410 code_expired`, 429 `{code:'rate_limited'}`, resend wait as `200 {retryAfter}` | expired is `400 otp_not_found`; 429 is `{error:'rate_limited',retryAfter}` + `Retry-After`; a pending code is `429 otp_pending` | overrides use `flowAnswer(<case id>)` |
| 12 | `mockAuthFlows` | recovery confirm: 400 for a weak password | the password policy is checked first: `422 weak_password {reason}` | follows the backend order |
| 13 | `mockSessionIdp` logout | any `post_logout_redirect_uri` honoured; a logout **without** `id_token_hint` ended the live session and redirected | unregistered URI is a **400** page; without `id_token_hint` a live session gets the **confirmation page and stays signed in**; `state` is echoed on the redirect | all three modelled. The same claim was wrong in `docs/design/SESSION-MANAGEMENT.md` §3 (it said `client_id` + registered URI is enough); corrected |
| 14 | all three IdP fakes | authorize fragments `state, session_state, code` / `error, state`; no PKCE check | fragments also carry **`iss`**; Keycloak refuses a request without the S256 challenge (`error=invalid_request`) | `authorizeFragment()` |
| 15 | all three IdP fakes | tokens without `email_verified`, `azp`, `typ`; `mockKeycloak` had no `id_token` | every contract claim present; ID token carries the nonce | `fakeTokenResponse()` |
| 16 | `mockApi` `failWith: 500/429`, `failWrites` | `{error:'mock_failure'}` | `{error:'Internal server error',code:'internal_error'}`; 429 `{error:'rate_limited',retryAfter}` + `Retry-After` | contract errors |

### 17. A product bug the old fake was hiding: the dashboard cards on real data (fixed in #36)

`mockApi` (and `routeTripList`) answered `GET /api/trips` with full trips, destinations included.
The real backend listed **bare trip rows**, so against the real stack a trip with two cities, a day
and an activity showed **"0 cities · 10 days · 0 places"** and an **empty route** (checked on the
real stack with a browser sign-in). #36 fixed the product: the list now carries a per-trip summary
(`destination_count`, `day_count`, `activity_count`, `route[{city_name,lat,lng,order_index,start_date,end_date}]`,
still no `destinations`). That shape is `shapes.tripListItem` in `contracts/api-fidelity.json`;
`contract-api.spec.ts` asserts it (including the counts and the route of a real trip) against the
real backend, and the fakes build it with `toTripListItem` (`fake-fidelity.spec.ts`). The dashboard
card test asserts the counts again.

## Audit table: every fake, what it encodes, who pins it

"Pinned by" is a real-stack test (A) unless it says otherwise. "Gap" is what stays unproven.

### Identity provider (Keycloak 26.6.1)

| Fake | Behaviour it encodes | Pinned by | Residual gap |
|------|----------------------|-----------|--------------|
| `fixtures/mockSessionIdp.ts` (session-lifecycle), `fakeIdp` in `qa-followup.spec.ts`, `fixtures/mockKeycloak.ts` | refresh with a dead SSO session: **400 `invalid_grant` "Session not active"** (what keycloak-js treats as "session over") | `contract-idp` "RP-initiated logout", "session ended by an admin" | Idle/max expiry is not waited for; an admin logout stands in for it (same server answer) |
| same | refresh with an unknown token: 400 `invalid_grant` "Invalid refresh token" | `contract-idp` "unknown refresh token" | rotation (`revokeRefreshToken=true`, the default) reuse answers: `idp-session-hardening.spec.ts` (real Keycloak) and `real-stack-journeys` test 7; the plan side in `terraform/keycloak/tests/refresh-tokens.tftest.hcl` |
| same | **network error vs 400**: `down`/`abort` modes make every request fail like an unreachable host; `hang`, `error500` | not pinnable against a healthy Keycloak | by nature: how keycloak-js and the app classify non-400 failures is covered by `frontend/tests/auth-session*.test.ts` and the fakes' own specs |
| same | silent check-sso: `prompt=none` with a session answers a 302 with `code,state,session_state,iss` in the **fragment**; without a session `error=login_required,state,iss`; no `prompt` shows the login page (200) | `contract-idp` "silent check-sso" | the iframe/third-party-cookie behaviour of real browsers (ITP, blocked storage, LNA) is not reproducible headlessly: SESSION-MANAGEMENT gaps G-ITP/LNA |
| same | PKCE: a request without `code_challenge_method=S256` is `invalid_request` | `contract-idp` "authorize without a PKCE challenge" | |
| `mockSessionIdp` | logout with `id_token_hint` + registered URI: 302 straight to the URI (+`state`), session ended, cookies cleared; hint-less live session: confirmation page; unregistered URI: 400; no params: confirmation page; no session: plain 302 | `contract-idp` "RP-initiated logout" and "logout without id_token_hint" | the confirmation page's POST (user presses "Logout") is not modelled |
| `mockSessionIdp` | cookies: one boolean `alive` shared by every tab of a context, like `KEYCLOAK_IDENTITY`/`KEYCLOAK_SESSION` | `contract-idp` asserts the two cookies exist after sign-in and are cleared by logout | SameSite/third-party partitioning of those cookies is browser behaviour |
| all IdP fakes | token response keys, access/ID token claims (`sub,sid,azp,typ,name,preferred_username,email,email_verified,exp,iat`, `nonce`), `iss` | `contract-idp` "token response and claims" | signatures: fakes use unsigned JWTs (keycloak-js does not verify them; the backend verifies real ones in the API contract) |
| all IdP fakes | token endpoint CORS: `Access-Control-Allow-Origin` = the app origin, `-Credentials: true`, preflight 200 | `contract-idp` "refresh with a live session" | |
| `mockSessionIdp`/`mockKeycloak`/`fakeIdp` | `3p-cookies/step1.html`: 200 html that posts "supported" | `contract-idp` (real page is 200 html mentioning `postMessage` and the support signal) | the real page answers "unsupported" in browsers without storage access; the fakes always say supported |
| `mockSessionIdp` `registrations` | a stub page for the sign-up endpoint | `registration-integration.spec.ts` drives the real form | the real form shown to an already-signed-in user (gap G3) is not faked |
| `mockSessionIdp` transport on WebKit | the same `answer()` function serves Playwright routes (Chromium) and, with `webkitNeedsServer` on WebKit, a real `node:http` server on `localhost:8080` (302s are real 302s there, top-level = `Sec-Fetch-Dest: document`) | `session-lifecycle.spec.ts` runs the same assertions on both engines. Why: Playwright's WebKit (2287) stops routing requests to a fulfilled origin after a top-level round trip through it (the token POST is sent, no route handler runs, connection refused) | the server needs port 8080 (the build bakes it in; CI runs no Keycloak): tests that use it queue for the port, and a port held by something else fails with a message. Routing quirks of Playwright's WebKit are therefore not exercised by those four tests |
| `mockKeycloakLoggedOut` | token endpoint answers `{}` 200 | n/a | never reached by the app (no code is ever issued); a real logged-out token endpoint would be 400 |
| `mockAccountCredentials` (`/realms/*/account/credentials?type=`) | list shape, empty `userCredentialMetadatas` for "no passkey" | `contract-idp` "account REST API" | the fake adds `userLabel` to every credential; real password credentials have none (the app reads it only for passkeys) |
| `fixtures/idp-theme/*.html` snapshots | what Keycloak renders with the japan-trip theme (rendered offline by `idp-theme-*.spec.ts`) | `contract-theme-snapshots` pins the element-id set of `username`, `error`, `error-client` | the other 14 snapshots (password, passkey, update-password, expired-session, info...) need a throwaway user and state to reproduce; regenerate with `capture.mjs` after a Keycloak or template change |

### Backend API

| Fake | Behaviour it encodes | Pinned by | Residual gap |
|------|----------------------|-----------|--------------|
| `mockApi`, `fakeApi` | 401 without/with a refused token: the two envelopes, `WWW-Authenticate` | `contract-api` "401: no Authorization header...", "genuinely expired token" | |
| `mockApi` `verification` | 403 `email_not_verified` for authenticated calls of an unverified account; `/users/me` stays open | `contract-api` "403 email_not_verified" | |
| `mockApi`, `mockTripStore` | 422 with `code` + flat `issues[{path,message}]` | `contract-api` "422 validation" (blank name, reversed dates, malformed body, latitude out of range) | the issue **messages** are zod's English text, not pinned verbatim; only `path` and keys are |
| `mockApi`, `mockTripStore` | 404 trip/hotel, 400 invalid id/slug, ownership 404 | `contract-api` trips test | nested 404 messages of `mockTripStore` ("Destination not found"...) follow `trips.ts` but only the trip/hotel ones are asserted |
| `mockApi`, `mockTripStore` | trips CRUD statuses and bodies: create 201, patch 200, delete **200** `{message}`, reorder 200 rows, hotel PUT 200, hotel GET 404 | `contract-api` trips test + `fake-fidelity` CRUD test | `PATCH /trips/:id/destinations/...` on the fake merges into the spec's stored row; the real update recomputes `updated_at` and enforces date-coherence triggers (422 `date_conflict`, backend unit tests only) |
| `mockTripStore`, `mockBudget` | If-Match (QA-01): 428 `precondition_required` without it for an editor or the owner of a trip with an editor, 409 `stale_trip`, 400 `invalid_if_match`, `ETag` and version bump on a save, DELETEs guarded too; the reorder checked the same way against the day's `order_version` (SV-04); the trip, budget, rates and expenses honour it (409 on another version, never 428) and bump their version; the move honours it without bumping | `contracts/api-preconditions.json`: `backend/src/routes/precondition-contract.test.ts` (real handlers, Postgres) + `fake-preconditions.spec.ts` (the fakes, no browser) | the caller's role is a store option (`as`), not a per-request token; a viewer's 403 is not modelled |
| `mockTrip`, `mockTripView`, `mockTripStore`, `mockSearchTrips`, `mobileScreens`, `demoTrip` | trip/destination/hotel/day/activity row shapes; **numeric-string** lat/lng; list rows without children; `hotel: null` | `contract-api` (real shapes) + `fake-fidelity` "every exported fake trip conforms" | `noCoordsTrip` deliberately carries blank-string coordinates (hostile input), so it is exempt; seeds a spec passes in by hand are the spec's responsibility |
| `mockApi` | `GET /users/me`: first call 201 (provisions), then 200; `email_verified`, `onboarding` | `contract-api` | `PATCH /users/me` preferences are merged client-side in the fake, validated by the real zod schema only in backend tests |
| `mockApi` | 429 `{error:'rate_limited',retryAfter}` + `Retry-After` | `contract-api` "429" (30 empty POSTs burn `tripCreatePerUser`) | the real limit and window (30/h) are not encoded in the fake |
| `mockApi` | 500 `{error:'Internal server error',code:'internal_error'}` | `backend/src/middleware/errors.test.ts` only (a healthy stack never answers it) | |
| `mockAuthFlows` (`/auth/email-verify/*`, `/auth/recovery/*`) | statuses and bodies of the cases in `contracts/auth-flows.json` | backend `auth-flows-contract.test.ts` (unit, real routes) + `registration-integration.spec.ts` / `idp-registration.spec.ts` "with the backend" (full stack, real mail) | the code is a fixed `123456` and the attempt cap is not modelled; the real flow needs Mailpit |
| `mockTripStore` `/geocode` | Nominatim proxy answers (`{success,data:[{lat,lon,display_name}]}`) | none | `GET /api/geocode` calls Nominatim over the internet; not exercised by the stack job (gap) |
| `mockApi` / `mockTripStore` `/city-feed` | Google News proxy answers (`{success,data:{kind,items:[{title,url,source,publishedAt}]}}`, 400 per bad parameter, 502 `feed_unavailable`, 429) from `fixtures/mockCityFeed.ts` | `backend/tests/adversarial/city-feed.test.ts` (faked fetch with a real feed shape) | `GET /api/city-feed` calls news.google.com over the internet; not exercised by the stack job (gap) |
| CORS of the fakes | `fakeApi` reflects the origin | not pinned (the real backend allows `ALLOWED_ORIGINS` only: `backend/src/middleware/cors*.test.ts`) | |

### Third parties

| Fake | Behaviour | Pinned by | Residual gap |
|------|-----------|-----------|--------------|
| `fixtures/mockOpenMeteo.ts` | forecast body (`latitude,longitude,current,daily` with the four daily arrays), a day per date of `start_date..end_date`/`forecast_days`, CORS `*`, 400/500/429 `{error,reason}` | `contract-openmeteo.spec.ts` against the live API (fixme when unreachable or throttled: a free third party must never fail CI by being down) | `current.time` is a fixed string; units objects are not faked |
| `fixtures/mockThirdParty.ts` (tiles, Google fonts, news RSS) | blank PNG tile, empty CSS, one RSS item | none | tile content is irrelevant to the app; `npm run check:tiles` already proves the provider serves real tiles; the RSS shape is Google's and is not pinned |

## Not faked, therefore not in scope

`idp-flow`, `idp-config`, `idp-hardening`, `idp-registration` and `registration-integration` already
run against the real stack. The rest of this document is about specs that run **without** it.

## When a contract test fails

1. Is it a real change (Keycloak upgrade, new backend field)? Update `contracts/*.json`, run
   `fake-fidelity.spec.ts`, fix the fake it names, update specs that relied on the old shape.
2. Is it a regression in the service? Fix the service; the contract is the spec.
3. Never loosen a contract to make a fake pass.
