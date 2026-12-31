> **Superseded 2026-12-11.** This roadmap stops at v4.2. The current one is `docs/design/ux-redesign-v4/07-roadmap-v5.md`.

# Roadmap: TravelMap

> **Resuming from any session? Start with [`NEXT-STEPS.md`](NEXT-STEPS.md)**: current status, order of work, owner decisions and working lessons.

> **2026-12-06:** the milestone list below stops at v4.2 (October). Since then: UX redesign v2 and v3 (`docs/design/ux-redesign-v2/`, `ux-redesign-v3/`, PRs #128 to #204) are shipped; the next milestone is the UX v4 sweep (`docs/design/ux-redesign-v4/`): phone trip page, generic planner, map, dashboard and editor fixes, emails. Production findings: `docs/design/ux-redesign-v4/01-production-findings.md`.

## Milestones

- ✅ **v2.0 Auth Infrastructure & Hardening** — Phases 1–9 (shipped 2026-05-28)
- ✅ **v3.0 Quality, Polish & DevX** — Phases 10–14 (shipped 2026-06-15)
- ✅ **v3.1 E2E Stabilization** — Phases 15–19 (shipped 2026-07-23)
- ✅ **v3.2 Security & Code Health Hardening** — Phases 20–26 (executed 2026-07-24 → 2026-10-04; merged to `main` as PR #23, green on Actions; leftovers: DEP-02 and SEC-17 Partial)
- ✅ **v3.3 UX & Product Polish** — Phases 27–34 (2026-10-08 → 2026-10-09; PR #27 `c7d54dc` seven owner-reported items UX-*, PR #28 `460a449` mobile UX-MOB-01, PR #29 `38b9108` passkey-first login PKF-01..04, PR #30 `432aba5` demo-parity test TEST-PARITY-01 and iOS redirect fix UX-NAV-02, PR #31 `7b22618` login theme cache-busting UX-KC-04, PR #32 residual items (Phase 34: INFRA-APPLY-01, INFRA-CFG-01, UX-SESS-01, UX-KC-05, UX-MOB-02, UX-SEARCH-02, UX-TRIP-03); all Complete except INFRA-APPLY-01 (Complete in the repo, Unverified on the real realm); not validated on real devices)
- 🔄 **v5.0 UX v4 sweep** (2026-12-06): V4-01 to V4-09 implemented and merged on `claude/intelligent-lamport-1nfq58` (2026-12-07); pending owner decisions, visual review on real devices and deployment
- 🔄 **Production readiness (post-v3.2)** — third batch (self-registration, REG-01..07) added on top, 53 commits after `d2dd404`; second batch PR #24 (89 commits, 2026-10-04 → 2026-10-08), merged as `d2dd404`; the registration batch is merged as PR #25 (`41f43d4`), docs PR #26 (`6d4c4f1`); self-hosting kit, internet hardening, A11Y-04/05, SEC-18; validation on the owner's real server pending

## Phases

<details>
<summary>✅ v2.0 Auth Infrastructure & Hardening (Phases 1–9) — SHIPPED 2026-05-28</summary>

- [x] Phase 1: Security Hardening (8/8 plans) — completed 2026-04-27
- [x] Phase 2: Trip Builder (9/9 plans) — completed 2026-05-04
- [x] Phase 3: Public Sharing (3/3 plans) — completed 2026-05-06
- [x] Phase 4: Passkeys (2/2 plans) — completed 2026-05-09
- [x] Phase 5: Internationalization (12/12 plans) — completed 2026-05-15
- [x] Phase 6: Local Infrastructure (6/6 plans) — completed 2026-05-19
- [x] Phase 7: Backend Hardening + KC Config (9/9 plans) — completed 2026-05-24
- [x] Phase 8: OTP + Passkey Campaign (8/8 plans) — completed 2026-05-26
- [x] Phase 9: Playwright Real Auth (7/7 plans) — completed 2026-05-28

</details>

<details>
<summary>✅ v3.0 Quality, Polish & DevX (Phases 10–14) — SHIPPED 2026-06-15</summary>

- [x] Phase 10: Design Tokens + IDP Theme (4/4 plans) — completed 2026-05-31
- [x] Phase 11: Error Handling (4/4 plans) — completed 2026-06-01
- [x] Phase 12: Terraform Expansion + Dev Script (2/2 plans) — completed 2026-06-02
- [x] Phase 13: Security Audit + Documentation (5/5 plans) — completed 2026-06-07
- [x] Phase 14: E2E Expansion + New User Parity (4/4 plans) — completed 2026-06-09

</details>

<details>
<summary>✅ v3.1 E2E Stabilization (Phases 15–19) — SHIPPED 2026-07-23</summary>

- [x] Phase 15: Triage + Config (2/2 plans) — completed 2026-06-21
- [x] Phase 16: Independent Spec Fixes (2/2 plans) — completed 2026-06-22
- [x] Phase 17: OTP + Login Helper (2/2 plans) — completed 2026-06-23
- [x] Phase 18: Passkeys Fixes (2/2 plans) — completed 2026-07-13
- [x] Phase 19: Session + Closure (2/2 plans) — completed 2026-07-23

Full outcome: 242 passed, 25 skipped (documented deferrals), 0 failed. See `.planning/milestones/v3.1-ROADMAP.md` for phase-by-phase detail.

</details>

### v3.2 Security & Code Health Hardening

Synthesized from `ANALISIS-REPO.md` (7 passes, ~85 actionable findings) and `codex-review.md`. Full findings and per-item verification status in `.planning/v3.2-CANDIDATE-REQUIREMENTS.md`. Requirements defined: `.planning/REQUIREMENTS.md` (82 requirements, 100% mapped). Status after PR #23 went green on Actions and the PR #24 batch: of these 82 plus DATA-04, 81 Complete and 2 Partial (DEP-02, SEC-17); the batch adds 5 rows (below). Per-requirement evidence: `.planning/phases/TRACEABILITY.md`. Phases 22-26 were executed from summaries only (no PLAN.md files).

- [x] **Phase 20: Critical Security** — OTP CSPRNG (SEC-01), widget XSS + CSP meta tag (SEC-02/03/04), remove `KC_ADMIN_CLIENT_SECRET` from prod Cloudflare env (SEC-14) — completed 2026-07-24 (CSP `connect-src` bug found and fixed later: `20-CSP-FOLLOWUP.md`)
- [x] **Phase 21: Deploy & Build Safety** — fix broken backend build (INFRA-03), gate deploys on CI (INFRA-01/02), pin wrangler (INFRA-04), fix KC healthcheck (INFRA-05), drizzle-orm/dompurify bumps (DEP-01)
 (completed 2026-07-30)
- [x] **Phase 22: Reliability Bugs** — all 16 confirmed bugs from the audit (BUG-01..16): drag-reorder persistence, 401 hang, first-login race, plus 13 lower-severity fixes
- [x] **Phase 23: Supply Chain, Secrets & Accessibility** — Leaflet bundled first-party (SEC-15), SW cache versioning (SEC-16), dead EXTERNAL_ASSETS (INFRA-06), Gitleaks triage + CI scanning (DEP-02/03), a11y violations (A11Y-01..05) — DEP-02 **Partial**; DEP-03 Complete since the green Actions run; A11Y-04/05 Complete in the PR #24 batch
- [x] **Phase 24: Architecture Debt & Test Coverage** — real ephemeral test DB + non-vacuous assertions (ARCH-06), CI e2e job fixed (ARCH-09), typed createDb/getDb/dbMiddleware (ARCH-01/M-01), all remaining arch/data/test debt (ARCH-02/03/05/07/08, M-02/09, PWA-01, DATA-01..03) — executed 2026-09-30 → 2026-10-03; ARCH-09 Complete (e2e job green on PR #23 head 2200c6e and on main)
- [x] **Phase 25: Business Logic & Demo Parity** — timezone date-shift bug (BIZ-11), cross-level date coherence (BIZ-07), expose is_optional/is_generic/maps_url/time/zoom_level through editor (BIZ-01..05), date-order validation (BIZ-06/08/09), remaining parity items (BIZ-10) — executed 2026-09-30 → 2026-10-03; BIZ-07 shipped as DB triggers in the follow-up
- [x] **Phase 26: Remaining Security Hardening & IdP Flow** — KC passkey flow restructure (KC-01, SEC-12), JWKS/JWT/OTP atomicity (SEC-05/06/07), remaining low-severity security findings (SEC-08..11/13/17..25) — executed 2026-09-30 → 2026-10-03; SEC-17 **Partial**; SEC-18 Complete in the PR #24 batch

### v3.3 UX & Product Polish

Owner-reported on 2026-10-08, after the registration batch (PR #25) merged. Requirements: UX-KC-01..03, UX-NAV-01, UX-TRIP-01, UX-TRIP-02, UX-SEARCH-01 (`REQUIREMENTS.md`, section "v3.3"), later UX-MOB-01, PKF-01..04, UX-KC-04, UX-NAV-02 and TEST-PARITY-01, then the Phase 34 residual items. Acceptance criteria per item are in the same file. Status: **all Complete** — PR #27 (`c7d54dc`), PR #28 (`460a449`), PR #29 (`38b9108`, passkey-first), PR #30 (`432aba5`, Phase 33: UX-NAV-02, TEST-PARITY-01) PR #31 (`7b22618`, Phase 33: UX-KC-04) and PR #32 (Phase 34, residual items). Design docs: `docs/design/TRIP-CREATION-UX.md`, `docs/design/MOBILE-COVERAGE.md`, `docs/design/PASSKEY-FIRST-LOGIN.md`. QA: `qa/UX-REPORT.md`. Phases are grouped for traceability; there are no PLAN.md files.

- [x] **Phase 27: Keycloak Screens** — redesign of every realm screen on the site/demo tokens, light/dark, mobile; one flat card on the base theme (UX-KC-01); device-derived passkey labels (UX-KC-02); the error / "back to application" link returns to the production app (UX-KC-03) — PR #27
- [x] **Phase 28: Navigation & Search Scope** — Home reaches the landing page for logged-in users (UX-NAV-01); search scope: own trips on authenticated pages, demo data on demo pages (UX-SEARCH-01) — PR #27
- [x] **Phase 29: Trip Creation Flow** — guided steps, place search, map with dashed route, day/activity editing, live preview, autosave and undo (UX-TRIP-01, the most critical objective of v3.3) — PR #27
- [x] **Phase 30: Trip View Parity** — saved trips shown like the demo, dashboard trip cards, loading / error / API-down states (UX-TRIP-02) — PR #27
- [x] **Phase 31: Cross-cutting Validation and Mobile** — unit, e2e, edge-case and visual validation (light/dark x 375/1280) in `qa/UX-REPORT.md`; mobile as a tested target with Playwright projects `mobile` and `mobile-android` and an `e2e-mobile` CI job (UX-MOB-01) — PR #27 / PR #28
- [x] **Phase 32: Passkey-first Login** — passkey prompt on load for browsers that used one, device memory, `passkey-done` credential branch, provider pin (PKF-01..04) — PR #29 (`38b9108`)
- [x] **Phase 33: Mobile-real Fixes and Parity Validation** — login theme served fresh with `?v=` cache-busting and friendly error pages (UX-KC-04, PR #31 `7b22618`), no `redirect_uri` error on iOS via `silentCheckSsoFallback: false` (UX-NAV-02, PR #30), demo-parity acceptance test (TEST-PARITY-01, PR #30; found and fixed 3 gaps, 1 documented)
- [x] **Phase 34: Residual Items** — single-step `keycloak-apply` with a destroy guard (INFRA-APPLY-01, Unverified on the real realm until `--dry-run` is read), `deploy-defaults.json` read by `common.sh` (INFRA-CFG-01), opt-in "Remember me" and session lengths (UX-SESS-01), versioned theme module imports (UX-KC-05), landscape editor / profile inset / pointer-aware pin hint / `<nav>` semantics (UX-MOB-02), search deep links to day and activity (UX-SEARCH-02), weather on the trip city view (UX-TRIP-03) — PR #32. Not taken (product decisions): external cover images (CSP), Takayama option labels (`activities.option_label`), news widget, per-IP sign-up throttle

- [x] **Phase 35: Sessions, Dead Ends and Trip-create Validation** — session management standard and fixes (SESS-01: refresh failure ends the tab's session with a "Your session ended" notice, cross-tab login/logout, Sign up probes a live SSO session, local-network prompt hint; `docs/design/SESSION-MANAGEMENT.md`), Keycloak "already logged in" / "link expired" pages with a way back to the app (UX-KC-06; `docs/design/THEME-ERROR-PAGES.md`), client/server trip validation aligned with a shared corpus, inline errors in the dashboard modal and `validation_issues` in the request log (TRIP-VAL-01) — PR #34 (`abdbfe5`). Open: G5 (`handleSessionExpired` redirect loop on persistent 401), G3 residual, G6 (`revoke_refresh_token`)

- [x] **Phase 36: Phase 35 Follow-ups** — API 401 no longer redirects (SESS-02, G5), opt-in refresh-token rotation and discoverable-credential flag (INFRA-RT-01, G6), Playwright `webkit` / `mobile-webkit` projects in job `e2e-webkit` (E2E-03; first CI run is its validation) — PR #35 (`51604a4`). Not taken: G7/G3 load-time `prompt=none` recovery (owner decision)

- [x] **Phase 37: Real-stack Validation and Findings** — owner request "tests must run on a real Keycloak and backend": 11 real-stack journeys (sign-up with passkey, trips, session end, logout, passkey-first, rotation) run in `idp-flow` (TEST-REAL-01). The real stack exposed three bugs, fixed here: no automatic Keycloak navigation after a failed account load (SESS-03), dashboard cards `0 cities, 0 places` because `GET /api/trips` returned bare rows (TRIP-LIST-01, new `destination_count`/`day_count`/`activity_count`/`route`), long identity pushing Sign out off-screen at 390 px (UX-MOB-03); editor overflow of 23 px not reproduced (defensive CSS only) — PR #36 (`b3b4c72`). Fake-vs-real contract tests (TEST-FIDELITY-01) landed in PR #37 (`fba8140`)

- [x] **Phase 38: Email and OTP Experience** — dedicated sender for Keycloak and backend e-mail (MAIL-01), branded templates (MAIL-02), OTP-confirmed proactive password change (PWD-OTP-01), OTP ergonomics research and low-risk implementation (OTP-UX-01) — owner request 2026-10-14; MAIL-01 in PR #38; MAIL-02, PWD-OTP-01 and OTP-UX-01 in PR #41 (`b3e64bd`). Open: PWD-OTP-02 (close the `kc_action=UPDATE_PASSWORD` bypass: first `max_auth_age` config on the required action, then an optional custom SPI). Runs in parallel with: CI Docker-pull resilience, G7 load-time SSO recovery, WebKit specs without `fixme`, editor overflow diagnostics

- [x] **Phase 39: Map Interaction** — cooperative gestures so maps never hijack page scroll, with +/- buttons and keyboard (MAP-GESTURE-01) — owner request 2026-10-14; PR #40 (`948c890`)
- [x] **Phase 40: Robustness and Recovery** — G7 recovery (SESS-04), WebKit session specs through a stub IdP (E2E-04), backend deadlock retry (BACKEND-RACE-01), editor overflow guard (UX-MOB-04) — PR #40 (`948c890`); CI Docker pull retries, caches and mirrors landed in PR #39 (`0711064`)
- [x] **Phase 41: Password-change Re-authentication** — `kc_action=UPDATE_PASSWORD` asks for a new sign-in after 120 s (PWD-OTP-02a); owner request 2026-10-15; PR #42 (`7116c60`). Owner decision 2026-10-15: PWD-OTP-02b (custom Java required action that also needs the e-mail code) is dropped from the backlog for now; the residual `kc_action=UPDATE_PASSWORD` gap stays documented in `docs/design/PASSWORD-CHANGE-OTP.md`
- [x] **Phase 42: Trip Deletion and Passkey Chooser** — delete a trip from the editor with a confirmation dialog (TRIP-DEL-01, PR #43 `f914254`); remember the last-used passkey so sign-in does not ask which provider (PASSKEY-LAST-01, PR #44 `eb312e5`) — owner requests 2026-10-15
- [ ] **Phase 43: Session Audit and Remaining Backlog** — independent audit of session management against OAuth/OIDC/OWASP/NIST (SESS-AUDIT-*), Keycloak upgrade study (INFRA-KC-UPGRADE-01), sign-up throttle and unverified registration items (REG-06, REG-01, REG-07, QA-01), password-changed notifications and Keycloak credential events (PWD-NOTIFY-01, KC-EVENTS-01) — owner request 2026-10-15; in progress. Dropped by the owner: PWD-OTP-02b, filing the Playwright WebKit upstream repro (the stub-IdP workaround from E2E-04 stays)
- [ ] **Phase 44: Codex Audit Triage** — verify and close the findings of the independent audit in `docs/audits/` (see REQUIREMENTS.md): identity (email change, recovery, exp), restore safety, CSP, service worker, UX dialogs, mocks that fabricate green; deferred items listed with reasons — owner request 2026-10-15; in progress

**Backlog (not scheduled):** none open. INFRA-KC-UPGRADE-01 (Keycloak 26.6.1 to 26.8.1) is merged (PR #51, `00c13a1`; runbook in `docs/SELF-HOSTING.md`); whether the server runs 26.8.1 is the owner's `update.sh` step (see `NEXT-STEPS.md`).

---

### v4.0 Product Growth — Owner backlog 2026-10-16

Items reported by the owner on 2026-10-16. Not yet scheduled into phases. Grouped by area; full descriptions and implementation notes in `.planning/BACKLOG-V4.md`.

Status checked 2026-10-23 against `phases/TRACEABILITY.md`, `REQUIREMENTS.md` and the code on `main`. The v4.0 items first landed as direct commits on 2026-10-20 (`9e2552e`, `88e5707`, `9bd96a5`, `80a00cc` and others, no PR), were reviewed in PR #67 (`54cf3d7`), and were reworked in PRs #72, #75 and #76. "Delivered" means code plus tests on `main`; nothing here is validated on a real device.

#### Bugs (fix first)
- [x] **B1 — Chronological ordering in route list**: destinations must always render sorted by `start_date` ascending; adding a city inserts it in chronological position, not at the end. Two cities may share at most one day (last day of A = first day of B). (`routeView.ts`, `store.ts`) Delivered: PR #72 (`443bcac`), `frontend/src/modules/destinationOrder.ts` used by the editor and the viewers, `EditorStore` keeps stops sorted; tests `frontend/tests/destination-order.test.ts`, `trip-edit-store.test.ts`, `tests/e2e/trip-edit-destination-dates.spec.ts`. The shared-day rule is enforced by `findDestinationOverlap` (`model.ts`) and the DB triggers (BIZ-07).
- [x] **B2 — Tab text truncated for long city names**: `trip.html` dest-tabs need `max-width` + `text-overflow: ellipsis` + `title` tooltip. (`trip.html`, `main.css`) Delivered, then superseded by UX-TABS-01 (PR #75, `3ebf06c`): the ellipsis cut names, so tabs now wrap and show the full name; test `tests/e2e/trip-dest-tabs.spec.ts`.
- [x] **B3 — Overlap validation error shown too late**: "Destinations may only share their first/last day" should surface inline while the user picks dates, before attempting to save. (`model.ts`, backend `trips.ts`) Delivered: PR #72 (`443bcac`), inline `#dest-add-error` in the add sub-form (`validateNewDestinationDates`) and "Overlaps with <city>" in the city editor (`cityView.ts`); tests `frontend/tests/trip-edit-model.test.ts`, `tests/e2e/trip-edit-destination-dates.spec.ts`. The server side stays BIZ-07 (422 `date_conflict`).

#### UX — Date pickers
- [x] **U1 — End-date min bound**: when editing any "Ends" date input (trip or destination), set its `min` attribute to the corresponding "Starts" value; clear "Ends" if it would become invalid after "Starts" changes. (`tripView.ts`, `cityView.ts`) Delivered, with one deliberate change: `min`/`max` are set in the trip, city and add forms (`formHelpers.ts` `linkDateBounds`, `tripView.ts`, `cityView.ts`, `routeView.ts`; `frontend/tests/formHelpers.test.ts`). "Ends" is cleared automatically only in the add sub-form (it moves to the start date); in the trip and city forms an inverted range stays visible with an inline error instead of silently dropping what the user typed.
- [x] **U2 — Ask for dates when adding a destination**: after selecting a city in "Add a destination", show inline start/end date inputs (with `min`/`max` pre-calculated from siblings) before confirming. (`routeView.ts`, `placeBox.ts`) Delivered: PR #72 (`443bcac`), sub-form in `routeView.ts` with dates suggested after the latest end (`suggestDestinationDates`); `min`/`max` come from the trip dates and overlap with siblings is validated inline; tests as B3.

#### Route editor
- [x] **F1 — Clearer "Edit itinerary" button per city**: add an explicit edit CTA (pencil icon / "Edit days" button) visible on each destination row in the route list. (`routeView.ts`) Delivered: "Edit days" SVG icon button (`te-edit-days-btn`, PR #72); tests `frontend/tests/trip-edit-views.test.ts`, `tests/e2e/trip-edit-destination-dates.spec.ts`.
- [x] **F2 — Show visited countries on Trip tab**: derive unique countries from destination list and render as pills in the trip summary; feeds search context (F3). (`tripView.ts`, `model.ts`) Delivered: pills of the derived countries in `tripView.ts`, later extended by TRIP-CTRY-01 (countries chosen and stored, migration 0014; PR #76, `d9dfc0a`); tests `frontend/tests/countries.test.ts`, `trip-edit-countryPicker.test.ts`, `tests/e2e/trip-edit-scope.spec.ts`.

#### Contextual search
- [x] **F3 — Destination search scoped to trip countries**: pass `countrycodes` bias to Nominatim when searching destinations; still allow out-of-country results. (`geocoder.ts`, `placeSearch.ts`) Delivered as SEARCH-SCOPE-01 (PR #76, `d9dfc0a`), with a design change: `/api/geocode` forwards `countrycodes` as a restriction (Nominatim has no soft country bias), so out-of-country results are NOT offered while the trip has countries; no countries known means unrestricted. Tests `backend/tests/adversarial/geocode.test.ts`, `frontend/tests/placeScope.test.ts`, `geocoder-proxy.test.ts`. Real Nominatim unverified.
- [x] **F4 — Place search scoped to city**: pass destination coords as Nominatim `viewbox` (~150 km radius, `bounded=0`) when adding activities; show distance label when result is > 30 km away. (`geocoder.ts`, `cityView.ts`) Delivered as SEARCH-SCOPE-01 (PR #76, `d9dfc0a`), with a design change: bounded viewbox plus a haversine filter at 400 km (`MAX_PLACE_DISTANCE_KM`), distance label beyond 30 km, inline hint; tests as F3 plus `frontend/tests/trip-edit-placeSearch.test.ts`, `tests/e2e/trip-edit-scope.spec.ts`.

#### Discovery
- [x] **F5 — Iconic-place suggestions per city**: always show 3 suggestions below the day list; adding one replaces it with the next (never suggest what's already in the itinerary). Data source TBD: Wikidata SPARQL preferred (free, no key). (`cityView.ts`, new backend endpoint) Delivered: SUGG-01 (PR #76, `d9dfc0a`; endpoint `GET /api/suggestions`, gated in PR #67), `frontend/src/modules/suggestions.ts`; tests `frontend/tests/suggestions.test.ts`, `backend/tests/adversarial/place-lookups.test.ts`, `tests/e2e/trip-edit-scope.spec.ts`. Real Wikidata answers unverified.
- [x] **F6 — Place info preview when adding an activity** (DROPPED by owner decision, Phase 49: Wikipedia preview judged ugly and useless, Google Places costs money; code removed): show description + cover photo in an inline panel before confirming. Start with Wikipedia/Wikimedia Commons (free); evaluate Google Places API if richer data is needed. (`placeSearch.ts`, `cityView.ts`) Dropped: F6-DROPPED (PR #76, `d9dfc0a`); "View on Maps" by name replaces it (MAPS-LINK-01).

#### Trip viewer
- [x] **F7 — "Today" section in trip.html when trip is active**: if `start_date ≤ today ≤ end_date`, show today's activities prominently; if trip hasn't started, show countdown + next city. (`tripDetail.ts`, `trip.html`) Delivered: `frontend/src/modules/todayCard.ts` (called by `renderTodaySection`): active shows "Today in <city>" (as before), not started shows "Trip starts in N days" / "tomorrow" plus the first stop, finished shows nothing. "Today" is the viewer's local calendar day (the `dates.ts` convention; the old code used UTC `toISOString`, which showed the wrong day in the evening west of Greenwich); the card is static (no timer, no aria-live; the live countdown stays in the overview). Tests `frontend/tests/today-card.test.ts` (day before, first day, last day, end of day, Today card content). Not verified in a real browser.
- [x] **F8 — Dashboard "today" widget**: if a trip is active, show today's planned activities at the top of the dashboard; if no active trip, show next trip + countdown. (`dashboard.ts`, `dashboard.html`) Delivered: `renderTodayWidget` in `dashboard.ts` (active trip with its current stop, else next trip with days to departure; UX-WIDGET-01, PR #72). It shows the trip and current city, not the day's activity list. Test: `tests/e2e/ui-visual-rules.spec.ts` (styling, heading level, no overflow); there is no unit test of the active/upcoming selection logic.

#### Infrastructure
- [x] **I1 — Keycloak admin console only via Tailscale**: terraform an admin user (credentials in `local.tfvars`, gitignored) with `realm-management/admin` role; restrict `/auth/admin/*` at the network layer to Tailscale IPs. (`terraform/keycloak/main.tf`, Railway/proxy config, `SETUP.md`) Delivered differently: OWNER-ADMIN-01 (master-realm owner admin from `.env`, PR #71, `3ba83e3`) and OWNER-ADMIN-02 (Caddy gate on the `Tailscale-User-Login` header set by `tailscale serve`, ON by default, PR #77, `c1a618a`; the CGNAT-range idea cannot work behind Funnel). Tests `terraform/keycloak/tests/owner-admin.tftest.hcl`, `deploy/selfhost/tests/scripts.test.sh`. Live status is in `NEXT-STEPS.md` section 2 (forged-header test passed from outside the tailnet, console opened by the owner); TRACEABILITY still lists the gate against a live Tailscale as unverified.
- [x] **I2 — Enable user registration**: set `registration_allowed = true` in Terraform realm settings; add email-verification required action; add "Sign up" CTA on the frontend. (`terraform/keycloak/main.tf`, `frontend/src/`) Delivered as REG-01..REG-08 (PR #25 `41f43d4`, PR #71): registration is an explicit opt-in (`REGISTRATION_ENABLED`; the Terraform default is `!production`, not `true`), e-mail verification is the backend 6-digit code (`403 email_not_verified`) instead of Keycloak's `verify_email`, and the Sign up CTA is on the landing page. REG-01 stays Unverified in REQUIREMENTS.md; the smoke test (OPS-05) checks the sign-up state on the live host.


#### Exploratory / research
- [x] **E1 — Leaflet attribution**: OSM ODbL requires visible credit; attribution cannot be removed. Options: restyle it to blend with the UI (`attributionControl` CSS), or accept it as-is. Low priority. Delivered: attribution restyled with the theme tokens, visible and square (`main.css`, "Tile attribution"); `frontend/tests/tile-provider.test.ts` pins the required text and `css-tokens.test.ts` its contrast tokens.
- [x] **E2 — Google Maps evaluation**: free tier $200/month credit (~28k map loads); benefits include Places API, better tiles. Recommendation: implement F5/F6 with open sources first; revisit if data quality is insufficient. Superseded: the Places API part of the recommendation was dropped by the owner (cost, no billing account), so this is closed; the evaluation and the free "View on Maps" link are in `docs/design/PLACE-SCOPE-AND-LINKS.md`.
- [ ] **E3 — Evaluate Qwik (https://qwik.dev/) for the frontend** (owner request, 2026-10-22): analyse whether and how to adopt it. **Evaluated 2026-10-23, `docs/design/QWIK-EVALUATION.md`: no-go to migrate for the session-check problem** (the cost is one Keycloak round trip per document and resumability does not shorten it; Qwik 2 is still release-candidate and needs Vite 8, the repo is on Vite 5); keep same-origin hosting, measure on real devices, then option B or boosted navigation if it still hurts. The optional one-day spike (section 7 of that document) is not built. Several points are marked as not verified there (Qwik City base path in static export, nonce or hash for inline scripts under the CSP, keycloak-js with in-memory tokens, bundle size of a small multi-page app). Original brief: Questions to answer before any code: (1) does resumability (no hydration, lazy-loaded by interaction) fix the per-navigation session cost better than the planned mountable views / same-origin hosting (see `docs/design/SESSION-ARCHITECTURE-DECISION.md`, options A2, B, C)? (2) Qwik City routing and `keycloak-js` token handling: tokens in memory across navigations, silent check-sso, the auth-callback URLs; (3) can the current look stay pixel-identical (`main.css`, square corners, no emojis, tests `ui-square-corners` / `ui-no-emoji`), and Leaflet (client-only, `useVisibleTask$`) plus the Web Components (`Navbar`, `SearchBar`); (4) cost of porting 9 city pages, the editor and the dashboard against the 2.7k frontend tests and the Playwright specs (they navigate by URL); (5) PWA/service worker, GitHub Pages vs same-origin hosting on the server (static export vs a Node/edge adapter), CSP without `unsafe-inline`; (6) bundle size, build time, Node 22 and Vite compatibility, and maintenance risk. Deliverable: a short decision doc with a spike (one city page + login) and a go/no-go; no migration without the owner's OK.

Dependencies: UX-TRIP-01 and UX-TRIP-02 share the trip data adapters (API shape to editor/view model); UX-SEARCH-01 depends on the API client; UX-KC-01..03 touch the Keycloak theme and Terraform/deploy config only; UX-NAV-01 is independent.

### v4.1 Identity, account lifecycle and observability (proposed 2026-10-24)

Source: two read-only audits of `main` at `e32e26e` (Keycloak 26.x features not used; UX/UI, logging and measurement), plus owner requests of 2026-10-24. **Proposed, not yet scheduled by the owner.** Both audits were static reads: nothing was run against the real server, realm or browsers, and each item lists what is unverified. Effort S (hours), M (days), L (weeks). Order inside each block is the recommended order. Owner rules apply to all of them: no emojis, square corners, no paid services, host policies only on an explicit order.

#### Quick and low risk (do first)
- [x] **OBS-01 — Caddy access log without the query and with a declared retention** (S). Done (sandbox branch, not merged): the access log drops the query, Referer, X-Forwarded-For, the Tailscale identity headers and the source port, and truncates the client address (/24, /48); retention is the json-file driver (3 x 10 MB). Verified against a real Caddy 2.11.2 (`tests/caddy-access-log.test.sh`). Unverified: a real log line on the server. Merged in #105 and deployed 2026-10-29.
- [x] **OBS-02 — `scripts/logs-report.sh`** (S): jq summary of the existing JSON logs (5xx, 429, `auth.jwt_rejected`, ratelimit, slow routes by p95), from `docker compose logs` or a file; `status.sh` points to it. Done (sandbox branch, not merged); tested with a fixture log. Unverified: a run against the real `docker compose logs backend` on the server. Merged in #105 and deployed 2026-10-29.
- [~] **KC-EV-01 — Keycloak user and admin events with retention, metrics only behind Tailscale** (S, Terraform `keycloak_realm_events`). Today only credential changes are stored and admin events are off. Unverified: exact listener name for metrics, `org.keycloak.events` logging syntax on 26.8.1. Written on branch `kc-v4.1-identity`, off by default, not applied: `store_security_events` (30 days), `store_admin_events` (no representation); metrics only documented (`docs/SELF-HOSTING.md` "Events and retention"). Owner: dry-run first. Merged in #104, off by default (enable through `identity.auto.tfvars.json`, `docs/SELF-HOSTING.md`); not enabled on the server.
- [x] **PRIV-01 — Self-hosted fonts and a short `privacy.html`** (S). Done (sandbox branch, not merged): Inter 400/500/600/700 as woff2 (latin and latin-ext, SIL OFL 1.1 text next to the files) in the app, the login theme and the account theme; no request to Google Fonts remains in `frontend/`, `keycloak/themes/` or the CSP (`style-src`, `font-src` and `connect-src` lose the Google origins); `frontend/privacy.html` (en) linked from a footer on every page. Unverified: how the Keycloak pages look on a real server (the theme `jpAssetVersion` was regenerated), the e2e theme snapshots in `tests/e2e/fixtures/idp-theme/` still show the old Google link because they are captures of the rendered pages, and the privacy text needs the owner's review (contact for deletion). Merged in #105 and deployed 2026-10-29; the text of `privacy.html` is a draft for the owner to review.
- [ ] **OBS-03 — Timer that runs `status.sh` and alerts (e-mail or ntfy) on failure, login-error spikes or lockouts** (S/M). Mostly there: `scripts/alert-hook.sh` (log-based, e-mail or ntfy, off by default) and the timer examples in `deploy/selfhost/systemd/examples/` exist; only the host install is missing and it is the owner's call (2026-12-08: nothing more to build until then). A `status.sh` failure alert is not built.

#### Identity (Keycloak, all in Terraform)
- [x] **KC-MASTER-01 — Native passkey login and registration for the master realm, in Terraform** (owner request 2026-10-24). Today master is only read (`data "keycloak_realm" "master"`). Additive, behind a variable that is off by default, bootstrap password login kept (no lockout), relying party id = the public `.ts.net` host. Managing the policy needs the master realm imported into Terraform (risk: every attribute must be mirrored). Merged in #100 (`dfeb928`), off by default: variable `master_passkeys_enabled` / `MASTER_PASSKEYS_ENABLED`, master imported with every other attribute under `ignore_changes`, flow `master-browser-passkey`, rollback in `docs/SELF-HOSTING.md` ("Passkey for the console"). **Applied on the owner's server on 2026-10-24** (#102 first made the policy mirror the live master, so the real dry-run showed only `relying_party_id` and the Terraform-side deletion protection changing; apply: 1 imported, 14 added, 1 changed, 0 destroyed) and the owner registered a passkey. Still worth doing: a second passkey on another device, and check the console login with the password still works.
- [~] **KC-UP-01 — Verify and fix the ghost claims, then enrich the User Profile** (M). `avatar_url` and `preferences` are mapped from attributes the profile does not declare; with unmanaged attributes off they probably come out empty (unverified against the live realm). Declare them, add `locale`, set the unmanaged policy explicitly, add es labels (`keycloak_realm_user_profile`, `keycloak_realm_localization`). Finding: the claims are empty and nothing consumes them (app data lives in the backend). Written on branch `kc-v4.1-identity`, off by default, not applied: `user_profile_extra_attributes`, `user_profile_declare_locale`, explicit `unmanaged_attribute_policy` (stays disabled); registration and account console rendering UNVERIFIED (`docs/SELF-HOSTING.md` "User profile"). Merged in #104, off by default; not enabled on the server.
- [x] **KC-POL-01 — Client policies (PKCE S256, secure session) and a dedicated scope for the frontend** (M), removing `full_scope_allowed = true` (deprecation warning today). Written on branch `kc-v4.1-identity`, off by default, not applied: `frontend_dedicated_scope`, `frontend_full_scope_allowed`, `client_policies_enabled` (`client-policies.tf`); the policy keys on the scope so `account-console` is not caught. Executor and condition names UNVERIFIED against a real Keycloak (`docs/SELF-HOSTING.md` "Client policies"). Merged in #104, off by default; not enabled on the server. **CI applies the scope part (2026-11-04):** `scripts/ci/keycloak-flow.sh` applies the defaults first, then `frontend_dedicated_scope = true` and `frontend_full_scope_allowed = false`, and fails unless the plan is exactly five creations (the scope part plus two `account` client role mappings) and one in-place update of the SPA client; `tests/e2e/idp-spa-token.spec.ts` checks the token claims, the default scopes and the Account API on a real Keycloak. **Found by the first CI run:** with `full_scope_allowed = false` the profile page could not list passkeys, because Keycloak's Account REST API needs `manage-account`/`view-profile` in the token; `client-policies.tf` now maps those two roles back (only with full scope off). **Applied on the real realm 2026-11-06** (plan 5 to add, 1 to change, 0 to destroy; the owner checked the profile passkey list, adding and removing a passkey: all fine). **Client policy (2026-11-07):** the first real run answered 400; the executor id is `secure-session` and the condition key `scopes` (both fixed), and CI now applies the policy as its last step and passes with the SPA signing in under it (`scripts/ci/keycloak-flow.sh policy`). **Applied on the owner's realm 2026-11-11** (plan 2 to add, 0 to change, 0 to destroy; sign-in, sign-up and sign-out checked in a private window by the owner), so KC-POL-01 is done: `client_policies_enabled = true`, `frontend_dedicated_scope = true`, `frontend_full_scope_allowed = false`. Rollback in `docs/SELF-HOSTING.md`.
- [~] **KC-BF-01 — Escalating brute-force lockout and session limits** (S, `max_temporary_lockouts` above 0; `user-session-limits` in the flow). Written on branch `kc-v4.1-identity`, off by default, not applied: `brute_force_max_temporary_lockouts`, max wait, failure reset, `user_session_limit` (`session-limits.tf`); lockout risk in `docs/SELF-HOSTING.md`. Unverified against a real Keycloak. Merged in #104, off by default; not enabled on the server.
- [ ] **KC-STEPUP-01 — Step-up authentication (ACR/LoA) for sensitive actions** (M); the backend must require `acr`. Unverified: `acr.loa.map` attributes via Terraform. Deferred 2026-12-08 (judgment): the sensitive actions already ask for a fresh e-mail code or password (`password-change`, account deletion); step-up would need the realm changed and tested against the live Keycloak, with a lockout risk and no user-visible gain today.
- [ ] **KC-CLIENTS-01 — Client set** (deferred 2026-12-08: no consumer for `admin-tooling`, `mobile` or `reporting`; revisit when one exists): keep `frontend` (public, PKCE), `api` (bearer-only), `travelmap-recovery` (service); fold or remove `worker`; add `admin-tooling` (confidential, passkey-only flow through `authentication_flow_binding_overrides`) only if the console login is used; create `mobile` and `reporting` only when a real consumer exists. Each client gets a `.tftest.hcl`.

#### Account lifecycle and product bugs
- [x] **ACC-01 — Account deletion and export** (L, high risk: Keycloak, database and backups; REG-08). **Built, not yet run against the real server** (branch `feat/account-deletion`, unpushed). Owner decisions applied: immediate deletion after an export offer; backups kept 14 days and the privacy page says so; no admin endpoint (delete in the Keycloak console, then `sweep-accounts.sh`); JSON export without the share slug; re-authentication with `prompt=login&max_age=0` plus a recent `auth_time` checked by the backend (a later ACR step-up replaces it); a ledger of deleted Keycloak ids is the only residue and `restore.sh` replays it. Backend: migration 0017, `DELETE /api/users/me`, `GET /api/users/me/export`, resumable steps with a resume timer, `sweep-accounts` command; frontend: profile "Your data" section and `account-deleted.html`; kit: `replay-ledger.sh`, `sweep-accounts.sh`. Design: `docs/design/ACCOUNT-DELETION.md`; operations: `docs/SELF-HOSTING.md` "Deleting an account". **Open until the owner runs the steps in that section on a throwaway account**: that `manage-users` allows `DELETE /users/{id}` on Keycloak 26.8.1, that the access token has `auth_time`, that `prompt=login&max_age=0` works with the passkey-first login, the off-site backup retention (not set by this repo), and the real age of backend and Caddy logs. Real-stack specs (design section 12, items 1 to 6) are not written yet. Merged in #113 and VALIDATED by the owner on the real server on 2026-10-29 (export, deletion with a fresh sign-in, ledger entry, restore replaying the ledger, sweep dry run).
- [x] **ACC-01-EXPORT-V42 — Include v4.2 data in the account export** (S/M, follow-up): `backend/src/account/export.ts` (format version 1) lists profile, trips, destinations, hotels, days and activities only. Transit legs, the owner's budget, the owner's collaborator list (display names of other people: decide first whether to include them) and the calendar feed state are not in it; adding them is a shape change that bumps `EXPORT_VERSION`. **Done: `EXPORT_VERSION` is 2** (legs with stop indexes and city names, the owner's budget, collaborators as role and dates only, calendar link state without the token; tests in `routes/account-export-v42.test.ts`; `privacy.html` and `docs/design/ACCOUNT-DELETION.md` section 8 say so). Deletion already covers all of them (cascade, tested in `account/deletion-v42-data.test.ts`).
- [x] **F1 — re-sign-up after a manual Keycloak deletion** (part of ACC-01). Fixed in code: a verified sign-up whose address is held by the app row of an identity that Keycloak no longer has erases that row and creates the new account (never relinks by e-mail); an unverified address, a server that cannot check or an identity that still exists keep the 409, now with an honest message on the dashboard instead of "We couldn't load your trips"; a Keycloak that cannot answer is a 503. Tests: `backend/src/routes/account-f1.test.ts`, `frontend/tests/trip-cards-conflict.test.ts`. Not run against a real Keycloak; `real-stack-sessions` step 3 now pins the honest 409 (that stack has no recovery client, so the heal is not exercised there). Merged in #113 (validated on the real server together with ACC-01).
- [x] **F2 — Keep the editor draft across re-login** (M; `trip-edit/draft.ts`, `app.ts`): the draft is copied to `sessionStorage` when a save gets 401 and when the page goes away; Restore or Discard is offered after the login. Real-stack spec `real-stack-sessions:7` rewritten and not run.
- [x] **F8 — Revoke a share link** (M; `views/shareView.ts`, `POST /api/trips/:id/share/revoke`; the slug also rotates on every visibility change, delivered in COLLAB-01, and "Stop sharing" is explicit): Revoke link (with confirm) makes the trip private and replaces the `public_slug`, so the old link is a 404 for good and sharing again gives a different one; the Share step previews the published notes and URLs (DP-02, UI only: the public DTO allowlist of DP-02 is still open). No migration.
- [~] **ID-D05 — Enforce "register another passkey first" on the server side** (S/M): done in code: the profile page deletes a passkey with `DELETE /api/users/me/passkeys/:id` (backend, Keycloak admin API of the `travelmap-recovery` client): a sign-in no older than 300 s (`403 reauth_required`, the page signs in again with `prompt=login` and finishes the delete on return), a per-user lease (migration 0022) against two parallel deletes, a "passkey removed" mail sent by the backend itself (Keycloak may not announce an admin-API removal), and the rule "never the last passkey of an account without a password" (`409 last_passkey`). The realm action `delete_credential` is now OFF by default (`delete_credential_action_enabled = false`, `DELETE_CREDENTIAL_ACTION_ENABLED=false`), which closes the direct `kc_action` link. **Left for the owner:** deploy the new backend and frontend first, run `./scripts/keycloak-apply.sh --dry-run`, read the plan, then `./scripts/keycloak-apply.sh`; try the direct link on a throwaway account; rollback `DELETE_CREDENTIAL_ACTION_ENABLED=true` and apply. UNVERIFIED against a real Keycloak 26.8.1: the admin credential calls and what the realm does with `kc_action=delete_credential` once the action is off (`real-stack-account:1` pins the old behaviour and was not run). `docs/design/PASSKEY-LAST-DELETE.md` sections 6 and 7.

#### Measurement and product events
- [x] **APPEV-01 — `app_events` table** (M, migration 0015): closed enum (`signup_verified`, `trip_created`, `trip_shared`, `trip_deleted`, `otp_failed`, `ratelimit`), actor as HMAC or null, 90 days retention with purge. Built on a local branch, not merged or deployed: `recordEvent` (fire and forget, per-type ceiling), actor = HMAC of the Keycloak subject under the optional `EVENTS_HMAC_SECRET`, CHECK constraints on type and actor shape, `purge-events.sh` and its timer; docs in `docs/SELF-HOSTING.md` ("Product events and statistics"). Unverified: nothing ran on the real server. Merged in #109 and deployed 2026-10-29 (migrations 0015 and 0016).
- [x] **STATS-01 — Owner statistics only through Tailscale** (M), using the admin-console pattern. Built as `deploy/selfhost/scripts/stats.sh` (read-only psql on the server) instead of an HTTP route: no new surface to gate; the reasoning and the gated-route follow-up are in `docs/SELF-HOSTING.md`. Not merged or deployed. Merged in #109 and deployed.
- [x] **CLIENTERR-01 — `POST /api/client-errors`** (M): rate limited, closed schema, for `onerror` and `unhandledrejection`. Built (migration 0016, table `client_errors`, `frontend/src/modules/clientErrors.ts`); not merged or deployed. Unverified: a real browser error against the live site. Merged in #109 and deployed.
- [x] **CI-METRICS-01 — Weekly failure rate per job through `gh api`** (S), starting with `idp-flow`. Built as `scripts/ci/job-failure-rate.sh` (needs `gh` auth; `docs/CI-COST.md`); tested on a fixture and a stub `gh`, not yet run against the real repository. Merged in #109.

- [x] **BUG-LEAFLET-01 — Uncaught `TypeError: Cannot read properties of undefined (reading '_leaflet_pos')` on trip.html when switching city** (S/M). Found on 2026-10-28 by the error reporter (CLIENTERR-01) in the e2e specs `trips`, `trip-weather`, `trip-view` and `trip-deeplink` (5 reports in 86 tests). Root cause (stack: `_onZoomTransitionEnd` > `_move` > `_getMapPanePos`): Leaflet 1.9.4 ends an animated zoom (`setView`/`flyTo`) with a 250 ms `setTimeout` that `map.remove()` does not cancel, and the callback only checks the private `_animatingZoom` flag, so it ran `_move` on a map whose panes were deleted by `teardownMaps()` on a city switch. Fix: `destroyMap()` in `modules/baseMap.ts` (`map.stop()`, clear `_animatingZoom`, `map.remove()`), used by `tripDetail.ts` and `overviewMap.ts`; unit test `tests/base-map-destroy.test.ts`; `mockApi` now records the bodies posted to `/client-errors` in `calls.clientErrors` and fails the running test (soft) on any, unless `allowClientErrors: true`, so every spec using it guards against this. Verified: 0 reports in the four specs (3 repeats), before the fix they failed. Merged in #111.

#### UX/UI
- [~] **SESSION-MEASURE-01 — Measure the "checking session" time on real devices** (S; iPhone and a browser that blocks third-party cookies), then decide option B of `docs/design/SESSION-ARCHITECTURE-DECISION.md` (M/L, 2 to 4 weeks, start with the dashboard route). Threshold used here: a habitual check above about 700 ms. The archived boosted-navigation patch is only worth merging together with B. The timing code and the guide are merged (#110, `?debug=session`); the owner still has to measure on a real iPhone and decide option B.
- [x] **I18N-01 — Spanish for the app pages** (M/L): `dashboard.ts`, `profile.ts`, `tripDetail.ts` and the pages are English-only while login and e-mails are en/es. Plan and progress: `docs/design/I18N-APP.md` (section 7). Owner decisions 2026-10-28: Spanish only, English default, order dashboard, profile, trip view, editor last, demo notes stay, no selector yet. **Done:** the `src/i18n/` core, the ratchet guard, the dashboard, the nav bar and search bar with the skip link and footer of every page, the profile page and the account deletion flow, the trip page as a whole (state, map, weather, news, legs between stops, calendar panel; error text by status) and now the trip editor as a whole (step 6: form, destinations, days and places, share and collaborators, budget, transits, pickers, preview, dialogs, errors by status, its own `editor` area), all in Spanish with the Argentine "vos" (`tests/i18n-voseo.test.ts`), the catalogs split by text area (a page loads only its own areas, Spanish as lazy chunks per area), and the whole thing behind the build flag `VITE_SPANISH_UI` (off in public builds). and now the landing page, the 8 demo city pages and their map, widgets, countdown and search entries (the rest of step 4: `site` area, `data-i18n-vars`; the itinerary data stays as written), and `privacy.html` (2026-11-05, still a draft the owner approves). **Switched on 2026-11-05** in every build (`VITE_SPANISH_UI=false` is the rollback). **Delivered 2026-11-06/07:** the footer language selector ("Language / Idioma", English / Español, on every page including profile; saved choice, then claim, then browser `es*`, else English; `<html lang>` follows) and `ui_locales` on the login, sign-up and re-authentication redirects (`src/i18n/languageSwitch.ts`, `uiLocaleOption` in `src/auth/keycloak.ts`; no realm or Terraform change: the realm already supports en/es), with `tests/e2e/language-switch.spec.ts` (fakes only; written, not run in the sandbox). **Left (owner side):** the manifest (`name`, shortcuts) and the owner's review of `src/i18n/catalog/es/*.ts`.
- [x] **PERF-01 — Performance budget** (S/M): Lighthouse performance only reports today (`security.yml`), no bundle budget, LCP on real mobile never measured. Merged in #110 (bundle budget and Lighthouse floor).
- [x] **OFFLINE-01 — Offline banner with text and reason on every page** (S): `modules/offlineBanner.ts`, started by `main.ts`, dashboard, profile, trip page and recover (the editor keeps its own, more specific banner); `navigator.onLine` plus two failed API requests in a row; role=status, icon plus words. Unit tests `tests/offline-banner.test.ts`; Playwright `tests/e2e/offline-banner.spec.ts` written, not run. Merged in #108.
- [x] **A11Y-02 — Widen the axe job** (S): it covers 7 signed-out URLs, not `trip-edit`, `recover`, open dialogs or the Keycloak pages. `checkPasskeyCampaign` also redirects without a prior dialog, unlike new-user onboarding. Merged in #110.


Not planned (reasons in the audits): Organizations (single tenant), user federation, social login (clashes with passkey-first and duplicates accounts), token exchange, CIBA, Qwik migration (E3).

### v5.0 UX v4 sweep: simple, intuitive, modern, intelligent (2026-12-06)

Origin: the owner's standing goal (simpler, more intuitive, modern, intelligent, fluid UI/UX) and the production audit in `docs/design/ux-redesign-v4/` (`00-research-and-audit.md`, `01-production-findings.md`). Generic planner for any place in the world is an owner decision. Session-per-page validation is run by another session and is out of scope. Work packages run in parallel on separate branches `wp/v4-*`; each ends with its own note in `docs/design/ux-redesign-v4/` (what changed, before/after, tests, what was not verified).

| WP | Priority | Scope | Origin |
|---|---|---|---|
| V4-01 | P1 | Collaboration and roles: people list refreshes after inviting, self-invite message, Viewer/Editor controls hidden not disabled, owner name in the role banner, sharing checklist only for the owner, invitee dashboard puts invitations first, warning for invitations that cannot be delivered | Production findings 2b/2c |
| V4-02 | P1 | Phone trip page and dashboard: first screen shows the first itinerary row, actions into one menu, one row of tabs, floating button never covers cards, no duplicate "no dates", real or generated covers, 44 px targets (chips H/1/2/3, public checkbox) | Original goal, audit sections 4 and 8 |
| V4-03 | P1 | Generic AI planner: remove the Japan bias (tastes, examples, placeholders, catalog strings), fix counter, input style, ISO dates, covered status text, move the key setup behind the first useful question; design note for a deterministic core | Owner decision, audit section 9 |
| V4-04 | P1 | Editor: "Add transport" without a stray empty record, saved indicator with text and time, Plan/Map switch only on the plan view and never over the footer or content, fewer controls per row, generic search placeholders, minor copy | Production findings, audit section 8 |
| V4-05 | P2 | Fluidity: unhandled view-transition errors, place search latency and duplicates, create-trip latency (optimistic), offline states that offer the saved trip on dashboard and editor, speculation rules, motion tokens, immediate touch feedback | Audit sections 3.3 and 8 |
| V4-06 | P2 | IdP and e-mails: sender and subject say TPlan, one subject format, e-mail language follows the UI language, shorter resend cooldown, e-mail address no longer breaks mid-word at 390 px, direct "use a password" link, Keycloak theme change as `-v4` clone | Production findings 2 |
| V4-07 | P2 | Intelligence in context: Today card with time, ETA and weather; day overload and long-transfer hints; sort by proximity with preview and undo | Audit section 6 phase 4 |
| V4-08 | P3 | Print as a deliverable (cover, times, QR or link, no footer selectors, editor print stylesheet) and assistive-technology live region without hidden map messages | Production findings 2c |
| V4-09 | P3 | Map with identity: MapLibre plus OpenFreeMap prototype behind a flag, bundle and performance measurement against the strict budgets, decision note; Leaflet stays default | Audit section 10 |

Status 2026-12-07: all nine packages are merged on the integration branch (vitest frontend 8571 pass, backend 4145 pass, combined e2e chromium subset 146 pass; the 5 failing workflow-pinning tests are inherited from `cd00b8c`). Details per package: `docs/design/ux-redesign-v4/V4-0X-*.md`.

Decisions taken: OTP e-mail subject leads with the code and the code sits alone in its box (reversed from the first V4-06 rule after a real Gmail "Copy code" example, `OTP-ERGONOMICS.md` section 11; experimental `OTP-Token` header behind `OTP_TOKEN_HEADER`); Speculation Rules stay public-only; Leaflet stays the default map.

Owner items closed 2026-12-08: `MAIL_FROM_NAME=TPlan` applied, bundle ceilings approved, V4-09 D1 to D6 decided (no adoption now, see `V4-09-map.md`), recovery client secret rotated, real devices and browsers validated. Decided by the owner: no custom domain (so no DKIM/DMARC sender domain: e-mail to people who never signed in, the Gmail "Copy code" card and Apple autofill by sender domain are out of scope, not pending); the production test accounts and trips stay for future checks. V4-10 (invitations for people who never signed in) is built without e-mailing them (migration 0034, `V4-10-invite-by-email.md`). The generic "Submit" of Keycloak's base pages now reads Save / Guardar (copy only, `japan-trip-v4` messages).

Verified 2026-12-08 (see `02-production-verification-2026-12-07.md`): ownership transfer on production, real devices, Gmail and Apple autofill, Firefox and WebKit (owner). Not exercised live: rate limits (local tests only).

### v4.2 Gemini audit triage (2026-10-27)

Source: `docs/audits/2026-10-26-AUDITORIA-GEMINI.md` (sections 10 to 14). Each claim was checked against `main` before scheduling. Items marked "agent" run as parallel worktree agents, one branch each, merged one by one into the session branch. Same owner rules as v4.1. Delivered means code plus tests; nothing is validated on real devices.

#### Scheduled (executed by parallel agents)
- [x] **UX-KC-07 — 44 px inputs in the Keycloak themes** (S; audit 11.1.3). Delivered: the login theme already had 44 px; the account theme did not and now does; `frontend/tests/keycloak-theme-input-size.test.ts` pins both. `keycloak/themes/*/login.css` min-height and padding aligned with the app inputs; square corners kept.
- [x] **EXPORT-01 — Calendar export (.ics) and print stylesheet** (audit 13.3). Delivered: client-side `.ics` from `modules/icsExport.ts` (button in the trip viewer; floating local times, all-day events for untimed activities, hotel check-in/out and stays), one `@media print` block for a pocket itinerary; tests `ics-export.test.ts`, `print-stylesheet.test.ts`. Unverified: import into real calendars, print preview, iOS download.
- [x] **OFFLINE-02 — Last viewed trip available offline** (audit 12.2.2). Delivered: `modules/tripCache.ts` keeps the last 3 owner trips per user in IndexedDB (client side, so bearer tokens never reach `sw.js`); `trip.html` shows the copy with a text banner when the network fails, refreshes it on success, and wipes it on sign-out, 401 and user switch. Not verified on a real device.
- [x] **DND-01 — Move an activity to another day** (audit 12.2.3). Delivered: drag the grip onto another day tab, or use the labelled "Move to day" select in each row (keyboard and touch); shown at once, "Undo" puts it back, rolled back if the server refuses. Delivered: `POST .../activities/:actId/move` (`{ target_day_id, index? }`, full ownership cascade, target day must belong to the same trip, both days renumbered in one statement), `EditorStore.moveActivityToDay` / `moveActivityToDate`, drop targets in `ui/sortable.ts`. Tests: `backend/src/routes/trips.test.ts` (move block and the authorization matrix), `frontend/tests/trip-edit-store.test.ts`, `trip-edit-nav-sortable.test.ts`, `trip-edit-views.test.ts`. No Playwright spec yet.
- [x] **TRANSIT-01 — Transit legs between stops** (audit 13.1). Delivered: migration 0018 `transits`, `/api/trips/:id/transits` CRUD under the trip cascade, editor rows between stops, "Getting around" in the viewer; `reference_code` never in the public payload or logs. Unverified on a real device.
- [x] **DESIGN-GEMINI-01 — Four decision documents** (S, docs only). No code or migration; each ends with a recommendation and the owner decision needed.

#### Delivered after the owner decisions of 2026-10-27
- [x] **AI-BYOK-01 — Plan with AI using the user's own key** (`docs/design/AI-ITINERARY-BYOK.md`). Owner approved browser-direct calls and the `connect-src` widening. Delivered: Gemini, OpenAI and OpenRouter adapters (key in memory per tab, never sent to our API), `connect-src` hosts on `dashboard.html` only, mandatory preview, `POST /api/trips/import` (validated, rate limited). Unverified: no real generation with a real key, model ids and request fields may need adjusting; on Neon HTTP the import is not atomic (compensating delete).
- [x] **COLLAB-01 — Collaborators with roles** (`docs/design/COLLABORATION.md`). Owner chose selectable roles: viewer and editor; members see each other's display names. Delivered: migration 0020, role cascade (404 without access, 403 `insufficient_role`), invitations for verified registered accounts with a uniform 202 answer, Collaborators panel, "Shared with me", view-only editor. Budget and booking references stay owner-only. Follow-ups delivered in COLLAB-02 (decisions and threat model: `docs/design/COLLABORATION.md` section 13; migrations 0025 to 0029): invitation expiry (14 days, lazy, Resend, 410 on accept), "stop inviting me" (block one owner or everyone, uniform 202 kept), ownership transfer in two steps (offer, accept, with a confirmation that says budget and bookings move; one SQL statement; links rotated; survives the former owner's deletion), two-writer concurrency (per-row `version`, `If-Match`, 409 `stale_trip`, 428), optional invitation e-mails (en/es, caps 10 per owner and 3 per recipient per day, off switch). Follow-ups done (owner delegated the decisions): privacy page copy for collaborator data (rows, invitations, block list and switches, transfer offers, e-mail stamps and caps, deletion effects) and account export version 3 (`account.collaboration`: both switches and the block list by display name only, no e-mail or ids). Unverified: the backend integration tests were written but not run (no Postgres credentials in the build sandbox), nothing ran against a real Keycloak or mail transport, no real-device check. Remaining backlog: budget price on a transit leg or expense-to-leg link (needs a migration); optional ECB exchange-rate suggestion (excluded in v1: external call); owner review of the es catalogs.
- [x] **RECOVERY-ALERT-01 — Alerting on the recovery client** (owner chose alerting over the FGAP spike). Delivered: `recovery.client_used` / `recovery.client_anomaly` logs, `logs-report.sh` (OBS-02 minimal), optional `alert-hook.sh` (off by default; timers only as examples, nothing installed on the host).

#### Budget (slice 1 delivered; later slices not started)
- [x] **BUDGET-01 — Budget and multi-currency expenses, slice 1** (audit 13.2). Delivered with planned vs actual (owner decision 2026-10-27): migration 0019, owner-only CRUD, integer minor units, manual rates, Budget tab with a square-bar chart and a table; never in the public payload. Later slices (2026-11-06): CSV export built in the browser (owner only, no new route, BOM, dot decimals, formula-injection guard), "Add to budget" on a transit leg (prefill only, no migration), Spanish verified and fixed (dates, rate placeholder), real-browser and axe specs for the step. Then (2026-11-07) the stored relationship: an optional price on a leg and an optional link from an expense to a leg (migration 0030, both owner only, projected out for collaborators, the public payload and the calendar feed; account export v4; section 14). Not built, needs an owner decision: the optional ECB rate suggestion (server-side outbound call and external dependency that v1 excluded). See `docs/design/BUDGET-CURRENCY.md` section 13.

#### Owner decision needed (not executed)
- **UX-01 e-mail gate as a soft banner** (audit 11.1.1): the hard gate (`403 email_not_verified`) is the REG-02 abuse control; letting unverified accounts create trips widens spam and storage exposure. Needs an explicit owner call.
- **DPOP-01**, **IDP-01 scope reduction**: no-go now per `docs/design/DPOP-AND-RECOVERY-SCOPE.md`; only the optional one-day FGAP v2 spike on a disposable realm remains.

#### Rejected or already done (audit claims that do not hold)
- **VIS-01 dark Leaflet tiles**: already shipped, `html[data-theme="dark"] .leaflet-tile-pane` filter in `main.css`. No work.
- **IDP-03 Sign in with Apple / social login**: contradicts the v4.1 "not planned" decision (passkey-first, duplicate accounts) and Apple needs a paid developer account.
- **Unified SPA for the authenticated area** (audit 11.3.2) and **ticket in session storage to skip check-sso** (11.2.3): superseded by SESSION-MEASURE-01 and `docs/design/SESSION-ARCHITECTURE-DECISION.md` (measure on real devices first); a signed ticket in storage would also weaken the in-memory-token posture.
- **IDP-01 `travelmap-recovery` narrowing**: Terraform comments (`main.tf` around line 451) already record that Keycloak has no narrower built-in role; only the FGAP v2 study in DESIGN-GEMINI-01 remains.
- **Audit 14.4 "zero-knowledge" claim**: a key sent in `X-User-AI-Key` is visible to the server, so the design doc must choose between a browser-direct call (needs CSP `connect-src` for the provider) and an honest stateless proxy.
- Audit 12.1 B1..E2: confirmed already delivered, matches this file.

## Phase Details

### Phase 20: Critical Security
**Goal**: The two highest-exploitability vulnerabilities (OTP RNG, widget XSS) are patched, the frontend ships a second-line-of-defense CSP, and the production Cloudflare environment no longer holds an unused admin credential
**Depends on**: Nothing (first v3.2 phase)
**Requirements**: SEC-01, SEC-02, SEC-03, SEC-04, SEC-14
**Success Criteria** (what must be TRUE):
  1. OTP codes are generated with `crypto.getRandomValues` — the `Math.random()` call at `auth.ts:123` is removed; the implementation uses a single `Uint32Array` draw (no per-digit `% 10` loop that would reintroduce modulo bias)
  2. News/events widget inserts RSS data via safe DOM methods only — zero raw `innerHTML` sinks on untrusted RSS content in `widgets.ts`; manual devtools check shows no XSS-injectable path from RSS title/description fields
  3. All 9 city HTML pages and `trip.html` include a `<meta http-equiv="Content-Security-Policy">` tag; devtools console shows 0 CSP violations on page load including map tiles loading, news widget rendering items, and weather widget fetching
  4. `terraform/cloudflare/main.tf` no longer defines `cloudflare_worker_secret.kc_admin_client_secret`; `wrangler tail` on a deployed Worker shows no `KC_ADMIN_CLIENT_SECRET` env binding; the `japan-trip-worker` Keycloak client is retained for local/test use; full E2E admin fixture (`resetCredentials`, `createUser`, `deleteUser`) still passes after the Terraform change
**Plans**: 4 plans
Plans:
- [x] 20-00-PLAN.md — Wave 0: RED test infrastructure (OTP source-audit test + widget XSS tests)
- [x] 20-01-PLAN.md — Wave 1: SEC-01 OTP CSPRNG fix + SEC-14 Terraform cleanup
- [x] 20-02-PLAN.md — Wave 1: SEC-02/03 renderList DOM API rewrite + export
- [x] 20-03-PLAN.md — Wave 2: SEC-04 CSP Vite plugin + browser-verified 0-violations
**UI hint**: yes

### Phase 21: Deploy & Build Safety
**Goal**: The backend build succeeds, production deploys are gated on CI passing, and runtime dependency vulnerabilities are closed
**Depends on**: Phase 20
**Requirements**: INFRA-01, INFRA-02, INFRA-03, INFRA-04, INFRA-05, DEP-01
**Success Criteria** (what must be TRUE):
  1. `cd backend && wrangler deploy --dry-run` exits 0 — full green build (not just the `string_decoder` error gone; both `pg` and `neon-http` code paths verified; no new unprefixed-builtin errors after the `compatibility_date` bump)
  2. `deploy-frontend.yml` and `deploy-backend.yml` require the `typecheck`/`build`/unit-test CI jobs to pass before deploying; the `e2e` job is explicitly excluded from the gate until ARCH-09 is fixed; a failing typecheck job blocks a frontend deploy
  3. `wrangler` appears as a pinned version in `backend/package.json` `devDependencies`; no `npx wrangler` in any `backend/package.json` script
  4. `docker ps` shows the Keycloak container with `healthy` status (not `unhealthy` or `health: starting`); the healthcheck uses `wget` or `/dev/tcp`, not `curl`
  5. `npm audit --workspace=backend --omit=dev` shows 0 HIGH or CRITICAL vulnerabilities; `npm audit` confirms `GHSA-gpj5-g38j-94v9` (drizzle-orm) closed by the bump to `^0.45.2`
**Plans**: 2 plans
Plans:
- [x] 21-01-PLAN.md — Wave 1: Build fix (compatibility_date) + dep bumps (drizzle-orm, hono, drizzle-kit, dompurify)
- [x] 21-02-PLAN.md — Wave 2: KC healthcheck + CI test-backend/build-backend jobs + deploy workflow_run gates

### Phase 22: Reliability Bugs
**Goal**: All 16 confirmed reliability bugs from the audit are fixed — the most user-visible first, and remaining low-severity items cleaned up
**Depends on**: Phase 21
**Requirements**: BUG-01, BUG-02, BUG-03, BUG-04, BUG-05, BUG-06, BUG-07, BUG-08, BUG-09, BUG-10, BUG-11, BUG-12, BUG-13, BUG-14, BUG-15, BUG-16
**Success Criteria** (what must be TRUE):
  1. Activity drag-reorder persists across re-renders — dragging an activity to a new position keeps it there after a page refresh; `order_index` is updated in the optimistic swap and the API response is used to confirm state (BUG-01)
  2. A 401 response from any API call throws `ApiError(401)` immediately and triggers toast + redirect to login; no hanging promise, no dead spinner, no `setTimeout`-only redirect (BUG-02)
  3. Rapid concurrent `getMe()` calls at first login (simulated with two near-simultaneous requests) produce no 500; `auth.ts` uses `INSERT ... ON CONFLICT (keycloak_id) DO NOTHING` + re-select (BUG-03)
  4. `getHotel()` returns `null` on 404 without throwing (BUG-04); `createElement` defaults to `textContent`, raw `innerHTML` requires explicit opt-in (BUG-07); `upsertUser` is wired into the login path so KC email/name changes reflect in the app DB (BUG-08); SETUP.md documents the correct `terraform output -raw worker_client_secret` command (BUG-10)
  5. Remaining BUG-05/06/09/11/12/13/14/15/16 items pass the acceptance check in REQUIREMENTS.md (reorderActivities validates full ID set; stale `sessionStorage` comment corrected; `getUserInfo`/`getMe` use cases documented; lat/lng null uses `?? ''`; dead User-Agent header removed; `dest:any` replaced with proper narrowing; redundant query eliminated; slug regex tightened; per-user/hour OTP cap added)
**Plans**: Executed (summary-only, no PLAN.md): one pass, one commit per bug; see `phases/22-reliability-bugs/22-SUMMARY.md`
**UI hint**: yes

### Phase 23: Supply Chain, Secrets & Accessibility
**Goal**: Leaflet is bundled first-party (no CDN tags), the service worker serves fresh code to returning users, Gitleaks findings are triaged, secret/a11y scanning is added to CI, and the top a11y violations are fixed
**Depends on**: Phase 22
**Requirements**: SEC-15, SEC-16, INFRA-06, DEP-02, DEP-03, A11Y-01, A11Y-02, A11Y-03, A11Y-04, A11Y-05
**Success Criteria** (what must be TRUE):
  1. All 9 HTML files contain no `<script src="https://unpkg.com/...">` or `<link href="https://unpkg.com/...">` Leaflet CDN tags; `leaflet/dist/leaflet.css` is imported via Vite; the map still renders correctly on all city pages; `EXTERNAL_ASSETS` array in `sw.js` is removed or wired into the fetch handler (SEC-15, INFRA-06)
  2. `CACHE_NAME` in `sw.js` is derived from a build hash or version string; HTML/navigation requests use network-first or stale-while-revalidate; a redeployed app is served fresh on the next page load for a returning user with a primed cache (SEC-16)
  3. Gitleaks re-scan against HEAD shows 0 unresolved findings; all 14 prior `generic-api-key` findings are either documented as confirmed false-positives or had live keys rotated (DEP-02)
  4. `aria-expanded` is removed from `<input>` elements across all 12 affected pages; an axe-core run shows 0 `aria-allowed-attr` violations for this pattern; contrast violations on landing/dashboard/profile pages are fixed; `tripDetail.ts` `showError()` renders a proper heading element (A11Y-01..03)
  5. CI pipeline includes a Gitleaks/TruffleHog secret-scanning job and an axe/Lighthouse accessibility-scanning job; both run on each push to main (DEP-03)
**Plans**: Executed (summary-only, no PLAN.md): `phases/23-supply-chain-a11y/23-SUMMARY.md`, plus the QA follow-up `23-QA-FOLLOWUP.md`
**UI hint**: yes

### Phase 24: Architecture Debt & Test Coverage
**Goal**: Backend unit tests run against a real ephemeral DB with non-vacuous assertions, the CI e2e job is green for the first time in repo history, type safety is recovered across `createDb`/`getDb`, and structural/data-layer debt is resolved
**Depends on**: Phase 23
**Requirements**: ARCH-01, ARCH-02, ARCH-03, ARCH-05, ARCH-06, ARCH-07, ARCH-08, ARCH-09, M-01, M-02, M-09, PWA-01, DATA-01, DATA-02, DATA-03
**Success Criteria** (what must be TRUE):
  1. Backend unit tests point `DATABASE_URL` at a real ephemeral Postgres instance (migrations applied in `globalSetup`); `toContain([200, 500])` and `toContain([404, 500])` assertions are replaced with exact expected status codes; `npm run test --workspace=backend` passes with real DB-backed assertions; a CI `test-backend` job in `ci.yml` runs these tests on every push (ARCH-06)
  2. CI `e2e` job is green — `#trips-grid`/`#dashboard-login-prompt` visibility assertions no longer time out against the preview-build context; the job that has had a 100% historical failure rate since April 2026 now has a passing run in the Actions history (ARCH-09)
  3. `createDb` return type is no longer `any`; `c.get('db')` is typed without a cast; a single `dbMiddleware` replaces the ~20 duplicated `DATABASE_URL` guard + `getDb()` blocks across `trips.ts`/`auth.ts`/`users.ts`/`public.ts`; `trips.ts` authorization cascade has unit test coverage; driver selection uses an explicit env var (not a `localhost` substring check); `resolveActivity` executes a single JOIN instead of 4 sequential SELECTs (ARCH-01, ARCH-02, ARCH-03, M-01, M-02)
  4. E2E `waitForTimeout` hard sleeps (31 instances) replaced with web-first `expect(locator)` assertions; `test.skip(condition)` calls converted to `test.fixme(condition, reason)` or removed (35 instances); per-route `catch {}` blocks log the original error before rethrowing or are removed in favor of propagation to the global `onError` handler (ARCH-07, M-09)
  5. `email_otp_codes` has an index on `user_id`/`expires_at` with an opportunistic cleanup on `otp-request`; `users.email` has a DB-level unique constraint; `lat`/`lng` columns have `CHECK (lat BETWEEN -90 AND 90 AND lng BETWEEN -180 AND 180)` constraints; PWA manifest icons use first-party/precached assets (DATA-01..03, PWA-01)
**Plans**: Executed (summary-only, no PLAN.md): `phases/24-arch-debt/24-BACKEND-SUMMARY.md` (backend/DB half) and `24-E2E-SUMMARY.md` (ARCH-07/09)

### Phase 25: Business Logic & Demo Parity
**Goal**: User-created trips have field-fidelity parity with the demo — all editor fields are wired end-to-end from form to DB to view, date validation is robust and null-safe, and the confirmed timezone date-shift bug is fixed
**Depends on**: Phase 24
**Requirements**: BIZ-01, BIZ-02, BIZ-03, BIZ-04, BIZ-05, BIZ-06, BIZ-07, BIZ-08, BIZ-09, BIZ-10, BIZ-11
**Success Criteria** (what must be TRUE):
  1. `new Date('YYYY-MM-DD')` is replaced with local-date parsing (`new Date(y, m-1, d)`) throughout the frontend; a date-only ISO string (e.g., `2026-02-22`) renders the correct local day in a negative-UTC-offset timezone (confirmed fix for the live-reproduced `America/Argentina/Buenos_Aires` day-shift bug) (BIZ-11)
  2. `start_date ≤ end_date` is validated for trip, destination, and hotel records — null-safe (validation runs only when both dates are present; partial-date records remain valid); cross-level date coherence enforced in route handlers: day date within parent destination range, destination range within parent trip range, no overlapping destination ranges within a trip (BIZ-06, BIZ-07)
  3. Activity editor exposes `is_optional` checkbox, `is_generic` toggle, `maps_url` input (or auto-derived from lat/lng), `time` field, and `zoom_level` control; these fields propagate from form → Zod schema → DB → adapter → view type; the `optional_label` phantom field is cleaned up or removed (BIZ-01..05)
  4. `lat`/`lng` validated for numeric range (`-90 ≤ lat ≤ 90`, `-180 ≤ lng ≤ 180`) in Zod schemas; PATCH schemas require at least one field (`{}` returns 422, not 200); residual Spanish strings `"Desde"`/`"Hasta"` in `tripAdapter.ts` replaced with `"From"`/`"Until"` (BIZ-08, BIZ-09, BIZ-10)
**Plans**: Executed (summary-only, no PLAN.md): `phases/25-biz-parity/25-SUMMARY.md` (BIZ-07 deferred there) and `25-BIZ07-SEC22-OTP-SUMMARY.md` (BIZ-07, SEC-22, atomic OTP issuance)
**UI hint**: yes

### Phase 26: Remaining Security Hardening & IdP Flow
**Goal**: The remaining security surface is hardened — JWKS/JWT/OTP atomicity, production secrets environment isolation, self-XSS vectors closed, security headers complete, and the Keycloak passkey flow restructured to eliminate the confirmed structural smell
**Depends on**: Phase 25
**Requirements**: SEC-05, SEC-06, SEC-07, SEC-08, SEC-09, SEC-10, SEC-11, SEC-12, SEC-13, SEC-17, SEC-18, SEC-19, SEC-20, SEC-21, SEC-22, SEC-23, SEC-24, SEC-25, KC-01
**Success Criteria** (what must be TRUE):
  1. Keycloak `passkey-forms` subflow includes a `conditional-user-configured` executor wrapping the WebAuthn authenticator; E2E login passes for both a passkey-registered user and the dedicated no-passkey test user (`main.tf:170`, "no passkeys registered"); a negative E2E test asserts username-only auth (no credential) is rejected (KC-01, SEC-12)
  2. OTP attempt counter uses atomic `UPDATE ... WHERE attempts < 5 RETURNING` eliminating the TOCTOU race (SEC-07); JWKS cache force-invalidation includes a cooldown timestamp preventing DoS amplification (SEC-05); JWT verification errors return only a generic `invalid_token` body with issuer/realm detail logged server-side only (SEC-06)
  3. `profile.ts` passkey label rendered via `textContent` or `DOMPurify.sanitize` (SEC-09); `SearchBar.highlightMatch` uses safe DOM construction (SEC-10); Keycloak `error.ftl` includes `kcSanitize()` before `?no_esc` (SEC-11); `X-Content-Type-Options: nosniff` and `Permissions-Policy` headers present in `backend/src/middleware/security.ts` (SEC-20)
  4. CORS allowed origins separated by `ENVIRONMENT` — no `localhost:3000`/`:5173` in production config (SEC-23); Terraform `variables.tf` E2E user password defaults removed (SEC-19); `avatar_url`/`preferences` KC attribute mappers have `add_to_access_token: false` (SEC-25); Terraform documented as sole source of truth for `browserFlow` (SEC-13, ARCH-08)
  5. Remaining SEC-08/17/18/21/22/24 items remediated per per-item acceptance check in REQUIREMENTS.md (email fails loud in prod on missing RESEND_API_KEY; `sslRequired` verified vs Railway proxy config; Nominatim proxied or risk documented; public trip field exposure documented as intentional; `resolveDestination` returns 404 in both unauthorized and non-existent cases; health endpoint minimized or rate-limited)
**Plans**: Executed (summary-only, no PLAN.md): `phases/26-idp-flow/26-IDP-SUMMARY.md` (Keycloak/Terraform half) and `26-APPSEC-SUMMARY.md` (application half)
**UI hint**: yes

## Progress

| Phase | Milestone | Plans Complete | Status | Completed |
|-------|-----------|----------------|--------|-----------|
| 1. Security Hardening | v2.0 | 8/8 | Complete | 2026-04-27 |
| 2. Trip Builder | v2.0 | 9/9 | Complete | 2026-05-04 |
| 3. Public Sharing | v2.0 | 3/3 | Complete | 2026-05-06 |
| 4. Passkeys | v2.0 | 2/2 | Complete | 2026-05-09 |
| 5. Internationalization | v2.0 | 12/12 | Complete | 2026-05-15 |
| 6. Local Infrastructure | v2.0 | 6/6 | Complete | 2026-05-19 |
| 7. Backend Hardening + KC Config | v2.0 | 9/9 | Complete | 2026-05-24 |
| 8. OTP + Passkey Campaign | v2.0 | 8/8 | Complete | 2026-05-26 |
| 9. Playwright Real Auth | v2.0 | 7/7 | Complete | 2026-05-28 |
| 10. Design Tokens + IDP Theme | v3.0 | 4/4 | Complete | 2026-05-31 |
| 11. Error Handling | v3.0 | 4/4 | Complete | 2026-06-01 |
| 12. Terraform Expansion + Dev Script | v3.0 | 2/2 | Complete | 2026-06-02 |
| 13. Security Audit + Documentation | v3.0 | 5/5 | Complete | 2026-06-07 |
| 14. E2E Expansion + New User Parity | v3.0 | 4/4 | Complete | 2026-06-09 |
| 15. Triage + Config | v3.1 | 2/2 | Complete | 2026-06-21 |
| 16. Independent Spec Fixes | v3.1 | 2/2 | Complete | 2026-06-22 |
| 17. OTP + Login Helper | v3.1 | 2/2 | Complete | 2026-06-23 |
| 18. Passkeys Fixes | v3.1 | 2/2 | Complete | 2026-07-13 |
| 19. Session + Closure | v3.1 | 2/2 | Complete | 2026-07-23 |
| 20. Critical Security | v3.2 | 4/4 | Complete | 2026-07-24 |
| 21. Deploy & Build Safety | v3.2 | 2/2 | Complete | 2026-07-30 |
| 22. Reliability Bugs | v3.2 | 0 plans, 1 summary | Executed (summary-only, no PLAN.md); 16/16 requirements Complete | 2026-09-30 |
| 23. Supply Chain, Secrets & Accessibility | v3.2 | 0 plans, 2 summaries | Executed (summary-only, no PLAN.md); 9/10 Complete, DEP-02 Partial (DEP-03 on the Actions run; A11Y-04/05 in the PR #24 batch) | 2026-09-30 (+ QA follow-up, 2026-10-07) |
| 24. Architecture Debt & Test Coverage | v3.2 | 0 plans, 2 summaries | Executed (summary-only, no PLAN.md); 15/15 Complete (ARCH-09 once e2e was green on Actions) | 2026-10-03 |
| 25. Business Logic & Demo Parity | v3.2 | 0 plans, 2 summaries | Executed (summary-only, no PLAN.md); 11/11 Complete (BIZ-07 in follow-up) | 2026-10-03 |
| 26. Remaining Security Hardening & IdP Flow | v3.2 | 0 plans, 2 summaries | Executed (summary-only, no PLAN.md); 18/19 Complete, SEC-17 Partial (SEC-18 in the PR #24 batch) | 2026-10-03 |
| 27. Keycloak Screens | v3.3 | n/a | Complete (UX-KC-01..03; PR #27) | 2026-10-08 |
| 28. Navigation & Search Scope | v3.3 | n/a | Complete (UX-NAV-01, UX-SEARCH-01; PR #27) | 2026-10-08 |
| 29. Trip Creation Flow | v3.3 | n/a | Complete (UX-TRIP-01; PR #27) | 2026-10-08 |
| 30. Trip View Parity | v3.3 | n/a | Complete (UX-TRIP-02; PR #27) | 2026-10-08 |
| 31. Cross-cutting Validation and Mobile | v3.3 | n/a | Complete (UX-MOB-01; PR #28, `qa/UX-REPORT.md`) | 2026-10-09 |
| 32. Passkey-first Login | v3.3 | n/a | Complete (PKF-01..04; PR #29, `38b9108`) | 2026-10-09 |
| 33. Mobile-real Fixes and Parity Validation | v3.3 | n/a | Complete (UX-NAV-02, TEST-PARITY-01; PR #30, `432aba5`) and UX-KC-04 (PR #31, `7b22618`); real-phone validation Unverified | 2026-10-09 |
| 34. Residual Items | v3.3 | n/a | Complete in PR #32 (INFRA-CFG-01, UX-SESS-01, UX-KC-05, UX-MOB-02, UX-SEARCH-02, UX-TRIP-03); INFRA-APPLY-01 Complete in the repo, Unverified on the real realm (owner `--dry-run`) | 2026-10-09 |

## Post-phase work (v3.2, outside the original requirements)

Not part of the 82 requirements. Found by QA after Phases 22-26 and recorded in `.planning/qa/` (index: `qa/QA-INDEX.md`). Commits per item are in `phases/TRACEABILITY.md`.

- **Adversarial backend QA** (`QA-BACKEND-REPORT.md`): 11 new defects fixed (malformed-JSON 500, no body cap, path-id aliasing, JWT `exp` typing, mojibake in JWT claims, NUL bytes, `javascript:` URLs and others). The three `it.fails` it left open (SEC-07 issuance, SEC-22, BIZ-07) were closed afterwards, so the suite has no `it.fails` left.
- **Frontend QA** (`QA-FRONTEND-REPORT.md`) and follow-up (`23-QA-FOLLOWUP.md`): theme crash with blocked storage, offline PWA precache, search relevance/XSS, widget payload hardening, dark landing cards, floating search button, Keycloak-down states, double-submit trip creation, OTP requests sent to the wrong origin.
- **Demo regressions** (`QA-DEMO-FIXES.md`): CartoDB now serves "API KEY REQUIRED" tiles, so maps moved to keyless OpenStreetMap tiles (dark mode by CSS filter, attribution, tile-failure notice, SW never caches tiles); the trip overview map and Cities list lost in an earlier redesign were restored; the landing countdown became minute-based and minimalist.
- **CSP `connect-src` fix** (`20-CSP-FOLLOWUP.md`): the Phase 20 policy blocked the API origin, so every logged-in call failed in an enforcing browser. The policy is now derived from the resolved build env.
- **Review fixes** (`REVIEW-FIXES.md`): migrations run before the Worker deploys, same-repo-only deploys with pinned actions, `db:preflight` and a 503 schema guard, trip-edit survives a slow Keycloak, production-safe `import.sh`, build fails on missing CSP origins, service worker resilience.
- **Open from this work:** the CI Keycloak job (S3) was built in the PR #24 batch (below); the Neon smoke test (S4) is still not run (`qa/NEON-SMOKE-CHECKLIST.md`).

## Production readiness (post-v3.2)

Second batch, PR #24 (`git log origin/main..HEAD`: 89 commits, head `2d7a734`). Not phased: five parallel tracks, then one integration pass. Requirement rows: PROD-01..04, QA-01, plus A11Y-04, A11Y-05, SEC-18 closed (`REQUIREMENTS.md`). Evidence per item: `phases/TRACEABILITY.md`; reports in `qa/`.

Target topology: Pages frontend, and backend + Keycloak + Postgres on the owner's server `legion-server.tailad4a36.ts.net`, one Tailscale Funnel host on 443 with path routing (`/api`, `/auth`).

| Track | Delivered | Status | Report |
|-------|-----------|--------|--------|
| Self-hosting kit (PROD-01) | Node entry from the same Hono app, backend and Keycloak images, prod compose, Caddy proxy, deploy / keycloak-apply / funnel / backup / restore / update scripts, guide | Partial: sandbox stack 40/40, real server not validated | `qa/SELFHOST-REPORT.md`, `qa/INTEGRATION-REPORT.md` |
| Internet hardening (PROD-02, SEC-18) | CORS typo fix and allow-list, token strictness, rate limits, SMTP, scrubbed logs, headers, geocode proxy, Keycloak production profile | Complete (tests + live Keycloak production profile) | `qa/PROD-HARDENING.md` |
| Login redirect (PROD-03) | `loginRedirectUri()` and return-to-target after login | Complete | `qa/INTEGRATION-REPORT.md` #5 |
| System QA (PROD-04) | Migration 0010, preflight and readiness fixes, pool listener, Neon HTTP emulator suite (92 tests) | Complete on the emulator; real Neon unrun | `qa/QA-SYSTEM-REPORT.md` |
| Real-auth e2e | 66/66 real-auth Playwright on a real stack, 2/2 uat-passkeys; four test bugs fixed, none in the app | Complete (local) | `qa/QA-FULLSTACK-REPORT.md` |
| E2E hygiene and Keycloak CI job (QA-01) | Hygiene guard, 8 spec fixes, `keycloak-flow.yml` | Unverified: workflow not concluded on Actions | `qa/E2E-DEBT-KC-CI.md` |
| A11Y-04 / A11Y-05 | Marker declutter, landing LCP 5.4 s to 1.3 s (sandbox), lazy Leaflet | Complete (local measurements) | `qa/A11Y-LCP-FOLLOWUP.md` |

Progress: all tracks are merged into the branch and pass in the sandbox. On Actions, the checks for `2d7a734` on PR #24 were still running when this was written (`e2e`, `idp-flow`, `accessibility`, `test-backend`); `typecheck-frontend`, `typecheck-backend`, `build-backend`, `test-frontend`, `test-scripts` and `gitleaks` were green. Re-read them before merging.

Unvalidated gaps (none of these can be closed from a sandbox):
- Real Tailscale Funnel: `funnel.sh` only ran against a stub; whether `tailscale serve` adds the real client IP to `X-Forwarded-For` (so `TRUSTED_PROXY_HOPS=2` is right) is assumed.
- Real Gmail delivery of OTP and Keycloak mail; real passkeys on the `.ts.net` rpId in a real browser.
- Real Neon (the S4 smoke checklist); the production-profile brute-force tests (no admin client in production).
- The `Keycloak flow` workflow on Actions; Firefox/WebKit for the new specs.
- Legacy state move in `keycloak-apply.sh`, Cloudflare Tunnel and Let's Encrypt modes, `bootstrap.sh --install-*` on Ubuntu 26.04.
- Real-network LCP on GitHub Pages.

### Third batch: self-registration (REG-01..07)

PR #24 is in `main` as `d2dd404`; this batch is 53 commits on the same branch (`git log --oneline origin/main..HEAD`), four tracks and one integration pass. Registration is closed in production until the owner opens it.

| Track | Delivered | Status | Report |
|-------|-----------|--------|--------|
| IdP (REG-01, REG-05, REG-06) | Flow `registration-passkey` (no password, passkey required action), `travelmap-recovery` client, "Try another way" fix, theme link, reCAPTCHA option, production guards, purge timer | REG-01 Unverified, REG-05 Complete, REG-06 Partial (no per-IP sign-up throttle) | `qa/REGISTRATION-IDP-REPORT.md` |
| Backend (REG-02, REG-03) | Migration 0011, e-mail code verification, `403 email_not_verified` gate, recovery endpoints | Complete (real Postgres 16; Gmail not exercised) | `qa/REGISTRATION-BACKEND-REPORT.md` |
| UI (REG-04) | Sign up / Sign in, verify screen, passkey onboarding, `recover.html`, backup-password card | Complete (mocked IdP/API, Chromium) | `qa/REGISTRATION-UI-REPORT.md` |
| Integration (REG-07) | `contracts/auth-flows.json`, recovery role fix, real-stack e2e, `registration-stack.sh` in `keycloak-flow.yml`, self-host `register verify recover` | Unverified: workflow not run on Actions | `qa/REGISTRATION-INTEGRATION-REPORT.md` |

Unvalidated: GitHub Actions run of the extended `keycloak-flow.yml`; real Funnel, Gmail and passkeys on the `.ts.net` rpId; reCAPTCHA with real keys; the registration UI in a browser against the self-host stack; Firefox/WebKit. Open risk: no per-IP sign-up throttle.

Historical note (batch written 2026-10-08): the next steps were owner actions, `stack-e2e.sh` against the real host and the Keycloak flow job as a required check. They are done or superseded; what is open now is in `NEXT-STEPS.md` section 3.

*Full v2.0 phase details in `.planning/milestones/v2.0-ROADMAP.md`*
*Full v3.0 phase details in `.planning/milestones/v3.0-ROADMAP.md`*
*Full v3.1 phase details in `.planning/milestones/v3.1-ROADMAP.md`*
