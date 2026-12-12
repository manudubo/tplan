# Real-stack coverage: use cases x session states

> **Owner's principle (non-negotiable):** *"Tests must run against an instance of the REAL application, with backend,
> Keycloak, frontend and everything, so we have functional end-to-end tests that evaluate ALL use cases, session states and
> so on. Keycloak's administrative API can be used wherever it helps to evaluate sessions/users/etc."*

This page maps every user use case against every session state, says for each cell how it is covered today (a REAL-stack
spec, only mocks, or nothing), ranks the gaps, records what the new specs found, and says how to run all of it, with or
without Docker. It is the answer to "which of the things that can happen to a signed-in person have we actually watched
happen on the real stack?". Related: [TEST-FIDELITY.md](TEST-FIDELITY.md) (how the fakes are pinned to reality),
[SESSION-MANAGEMENT.md](SESSION-MANAGEMENT.md) (what each session state should do), `docs/audits/2026-10-15-*` and
`2026-10-16-*` (the scenarios the audits say were never run against a real Keycloak).

## 1. How the real stack runs

| Where | How |
|---|---|
| CI | `.github/workflows/keycloak-flow.yml`: `scripts/ci/keycloak-flow.sh` (Keycloak (the version pinned there, 26.8.1 today) + Mailpit in containers, realm applied by `terraform/keycloak`), `scripts/ci/registration-stack.sh` (Postgres 16, migrated backend, built frontend on :5173). The real-stack specs run in the step between the `restart-backend` reset and the contract specs, `--workers=1 --retries=0`. |
| A machine without Docker | `scripts/ci/local-real-stack.sh start` (this change): the same stack as local processes (Keycloak distribution, Postgres as the `postgres` user, a Mailpit-compatible sink `scripts/ci/mail-sink.mjs`), reusing the two CI scripts, so the realm and the app are the ones CI builds. `env` prints how to load the spec environment, `stop`/`clean` tear it down. Ports 8280 (Keycloak), 55432, 8787, 5173, 11025/18125. |
| Against a deployed server | Read-only: no. See [SELF-HOSTING.md](../SELF-HOSTING.md#running-the-end-to-end-suites-against-a-stack): the specs refuse a non-local server unless `E2E_ALLOW_NON_LOCAL=1` and the realm-changing ones unless `E2E_ALLOW_REALM_CHANGES=1`. |

Hygiene rules every real-stack spec follows (and reviewers should ask for): Chromium only (CDP virtual authenticator); a
unique user per test, deleted in a `finally`; realm settings only through `withRealm` (restored in a `finally` with its own
request context and a fresh master token, also after a timeout); no `waitForTimeout`, no `test.skip` (`test.fixme` only for a
missing precondition, which becomes a failure under `CI_KEYCLOAK=1 CI_BACKEND=1`); waiting is polling on an outcome
(`expect.poll`, or `stays()`, an observation window that watches a value stay put); every spec asserts what the user sees AND
what a server did (status codes of the real backend, Keycloak's session/credential lists through the admin API); no test
depends on another. Shared helpers: `tests/e2e/fixtures/realStackApp.ts`.

## 2. Inventory

**Use cases** (rows): U01 sign up with a passkey; U02 e-mail verification gate and code; U03 sign in with a passkey;
U04 sign in with a password / "Try another way"; U05 "Remember me"; U06 sign out; U07 cross-tab sign-in/out sync;
U08 account recovery by e-mail code; U09 dashboard; U10 create a trip; U11 edit trip, cities, days, places, hotel;
U12 delete a trip; U13 share / public link; U14 view a trip, deep links; U15 profile passkeys (list, add, remove);
U16 password set/change with a mailed code; U17 return-to after login, already-signed-in and expired-link pages;
U18 search; U19 weather / news widgets; U20 offline / PWA; U21 authorization between users; U22 the "session ended"
notice itself.

**Session states** (columns): S1 anonymous; S2 signed in fresh; S3 access token expired while the SSO session is alive;
S4 refresh token rotated / reused; S5 SSO idle expired; S6 SSO max expired; S7 ended by an admin (`DELETE sessions/{id}`,
`POST users/{id}/logout`); S8 user disabled; S9 user deleted; S10 password / credential / e-mail changed elsewhere;
S11 e-mail unverified; S12 realm settings changed (token lifespan, remember me); S13 Keycloak down or slow; S14 backend
down / 401 / 403 / 429 / 5xx; S15 clock skew; S16 two tabs; S17 two devices; S18 offline.
(Not states of this app, so not columns: *user deleted mid-session then re-created* is in S9; *consents revoked* and
*not-before pushed* do not apply, the app has no consent screen and the backend never calls Keycloak per request.)

## 3. Evidence index

`R` = a spec that runs against the real stack (`E` existing, `N` new in this change), `m` = hermetic spec on fakes
(mock IdP, mock API). Test names abbreviated; the file is authoritative.

| Id | Where | What it watches |
|---|---|---|
| E1 | `real-stack-journeys:1` | sign up with a passkey, real redirects, 403 `email_not_verified`, code from the mailbox, `/users/me` created |
| E2 | `real-stack-journeys:2` | create trips (modal, editor), view page, reload keeps the session, API read-back |
| E3 | `real-stack-journeys:3` | 422 validation from the real API (and its log line) |
| E4 | `real-stack-journeys:4` | SSO session removed by `users/{id}/logout`: notice, no redirect loop, Sign in returns to the page |
| E5 | `real-stack-journeys:4b` | the backend refuses the token while Keycloak has the session: notice, one revalidation, no redirect |
| E6 | `real-stack-journeys:5` | logout ends the SSO session, second tab goes anonymous |
| E7 | `real-stack-journeys:6` | passkey-first sign-in, "already signed in" page |
| E8 | `real-stack-journeys:7` | refresh-token rotation, replay revokes the chain, notice |
| E9 | `idp-flow` | sign-in variants: passkey, password, Try another way, disabled user, no credential, forged steps |
| E10 | `idp-hardening` | brute-force lock, redirect-URI allow-list, headers |
| E11 | `idp-registration` | sign-up, no-WebAuthn recovery, squatting, e-mail code gate |
| E12 | `idp-reauth` | password change asks for a fresh sign-in after `max_auth_age` |
| E13 | `idp-passkey-last`, `idp-passkey-first` | the passkey used last / passkey-first sign-in on the live IdP |
| E14 | `registration-integration` | sign-up through the app, verify, wrong codes, recover.html, down states, recovery 429 |
| E15 | `contract-idp` | token, refresh, logout, admin-ended-session contracts of Keycloak |
| E16 | `contract-api` | 401 (expired token), 403, 422, CRUD shapes, 429 of the backend |
| E17 | `contract-openmeteo` | the third-party forecast contract (fixme when unreachable) |
| N1 | `real-stack-sessions:1` | two devices, `DELETE sessions/{id}` of one: its notice, the other keeps refreshing and calling the API |
| N2 | `real-stack-sessions:2` | user disabled: notice, refresh 400, userinfo 401, API accepts the unexpired token then refuses it; re-enabled, data intact |
| N3 | `real-stack-sessions:3` | user deleted: notice, token dies by lifetime, public trip stays up; same e-mail signing up again gets 409 |
| N4 | `real-stack-sessions:4` | SSO idle expiry with the network held: session gone in Keycloak, notice, reload anonymous, Sign in |
| N5 | `real-stack-sessions:5` | SSO max lifespan: 200 refreshes until the limit, then 400 and the notice |
| N6 | `real-stack-sessions:6` | write while the token cannot be renewed (Keycloak cut): 401, revalidate, retry, saved once, no notice |
| N7 | `real-stack-sessions:7` | write after the admin ended the session: banner, typed text kept, nothing stored, Sign in returns to the editor |
| N8 | `real-stack-sessions:8` | offline past the token's expiry, edit, online: session kept, edit saved |
| N9 | `real-stack-sessions:9` | two tabs with strict rotation: both keep refreshing |
| N10 | `real-stack-sessions:10` | cross-tab sign-in: the other tab adopts the session and reloads its data |
| N11 | `real-stack-sessions:11` | deep links while signed out: view page leaks nothing, editor goes to Keycloak and back |
| N12 | `real-stack-sessions:12a/12b` | device clock 10 minutes ahead / behind |
| N13 | `real-stack-sessions:13` | "Remember me": persistent cookie, long idle limit vs short |
| N14 | `real-stack-account:1` | profile passkeys: list, add, delete, last-passkey guard, direct action on the last one |
| N15 | `real-stack-account:2` | password change with a mailed code: wrong code, right code, other device signed out, new password works |
| N16 | `real-stack-account:3` | admin resets the password and removes a passkey under a live session |
| N17 | `real-stack-account:4` | audit RI-01: token issued before an account recovery |
| N18 | `real-stack-account:5` | audit ID-D01: e-mail A to B, older token after the newer |
| N19 | `real-stack-account:6` | audit ID-D02: code mailed to A confirmed after the address became B |
| N20 | `real-stack-trips:1` | two users: every read/write of another user's trip tree is 404, no token is 401 |
| N21 | `real-stack-trips:2` | public link: share, anonymous read without credentials, unshare, share again, delete |
| N22 | `real-stack-trips:3` | delete a trip in the editor; second tab on the same trip |
| N23 | `real-stack-trips:4` | double click on Create makes one trip |
| N24 | `real-stack-collab:1` | QA-02: the owner invites in the editor, the editor accepts and renames a place, the owner sees it; two saves of the same place: 409 on screen, Reload recovers |
| N25 | `real-stack-collab:2` | QA-02: If-Match between two people: 428 without it (editor and owner), 409 stale, 400 malformed, ETag; last write wins on the trip and on reorder (If-Match refused); a move honours a stale version |
| N26 | `real-stack-collab:3` | QA-02: a viewer reads, every write is 403 `insufficient_role`, the trip page hides the edit link and says view only |
| m1 | `session-lifecycle` | notice, cross-tab, Sign up with a live session, "can't reach the sign-in service" |
| m2 | `session-recovery` | load-time recovery with the blind iframe (G7) |
| m3 | `session-401`, `session-401-new-device` | persistent API 401 never redirects |
| m4 | `auth-return-to` | return-to after login |
| m5 | `auth`, `trips`, `ui-consistency` (guest and signed-in states of the dashboard) | |
| m6 | `trips`, `dashboard-trips`, `trip-view`, `trip-edit*`, `trip-create-validation`, `trip-deeplink` | trip UI against a fake API, incl. 5xx, 429, slow, 404 |
| m7 | `trip-delete` | the Danger zone and its dialog |
| m8 | `password-change`, `passkeys` (fake account API), `ui-consistency` | dialog and profile on fakes |
| m9 | `registration-ui`, `registration-ui-a11y`, `otp-input` | the verification screen on fakes |
| m10 | `otp`, `passkeys`, `public-sharing`, `new-user-trip-creation`, `trip-edit-integration`, `auth` (real session) | real-stack-capable but `fixme` under `SKIP_REAL_AUTH` in CI: local only |
| m11 | `public-sharing` | public link on fakes / local backend |
| m12 | `search`, `search-scope` | search on fakes |
| m13 | `trip-weather`, `landing`, `city-pages` | widgets on stubbed third parties |
| m14 | `pwa`, `qa-sw` | manifest, service worker, offline demo pages (production build) |

## 4. The matrix

Evidence ids from the index above; cells list the specs. Columns are the session states of section 2.

| Use case | S1 | S2 | S3 | S4 | S5 | S6 | S7 | S8 | S9 | S10 | S11 | S12 | S13 | S14 | S15 | S16 | S17 | S18 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **U01** Sign up with a passkey | E1 E11 E14 | E1 | – | – | – | – | – | – | – | – | E1 E11 | – | m1 | E14 | N12 | – | – | · |
| **U02** E-mail verification gate and code | – | E1 E14 | · | – | – | – | · | · | – | N19 | E1 E11 E14 E16 N19 | · | · | E14 m9 | – | · | · | · |
| **U03** Sign in with a passkey (first / last used, discoverable) | E7 E9 E13 | E7 | – | – | N4 | – | E4 N7 | N2 | N3 | E13 N16 | – | · | m1 | · | N12 | N10 | · | · |
| **U04** Sign in with a password / "Try another way" | E9 N1 N13 | · | – | – | · | – | – | E9 N2 | – | N15 N16 N18 | · | N13 | · | E10 | · | · | N1 N15 | · |
| **U05** "Remember me" | N13 | N13 | – | – | N13 | · | · | – | – | – | – | N13 | · | – | · | · | · | · |
| **U06** Sign out | – | E6 m5 | · | · | – | – | – | – | – | · | · | · | m1 | · | · | E6 N10 | N1 | · |
| **U07** Cross-tab sign-in / sign-out sync | N10 | E6 N10 m1 | · | N9 | – | – | · | – | – | · | – | · | · | – | · | E6 N9 N10 m1 | · | · |
| **U08** Account recovery by e-mail code | E11 E14 | – | – | – | – | – | · | · | · | N17 | E11 N17 | · | E14 | E14 | – | – | N17 | · |
| **U09** Dashboard (list trips) | m5 | E1 E2 m6 | N8 | – | · | · | E4 N1 | N2 | N3 | · | E1 E14 | – | m1 | E5 E16 m6 | N12 | N10 | N1 | N8 |
| **U10** Create a trip (modal / editor) | – | E2 | · | – | · | · | · | · | · | · | E16 | · | · | E3 E16 m6 | · | N23 | · | · |
| **U11** Edit trip, cities, days, places, hotel (autosave) | – | E2 | N6 N12 | – | · | · | N7 | · | · | · | · | · | N6 | N22 m6 | · | N22 | · | N8 m6 |
| **U12** Delete a trip | – | N22 m7 | · | – | · | · | · | · | · | · | · | · | · | m7 | · | N22 | · | · |
| **U13** Share a trip / public link (owner and anonymous visitor) | N21 m11 | N21 | · | – | · | · | · | · | N3 | · | · | · | · | m11 | · | · | · | · |
| **U14** View a trip, deep links | N11 m6 | E2 N11 | · | – | · | · | E4 | N2 | N3 | · | · | · | · | E5 m6 | · | · | · | · |
| **U15** Profile: passkeys list / add / remove | – | N14 m8 | · | · | · | · | · | · | · | N16 | · | · | · | · | · | · | · | · |
| **U16** Password set / change with a mailed code | – | N15 | E12 | – | – | – | · | · | · | N15 | · | · | · | m8 | · | · | N15 | · |
| **U17** Return-to after login; already-signed-in and expired-link pages | E7 N11 m4 | · | · | – | · | · | E4 N7 | N2 | · | · | · | · | m1 | · | · | · | · | · |
| **U18** Search (own trips, demo data) | m12 | m12 | · | – | · | · | · | · | · | · | · | · | · | · | · | · | · | · |
| **U19** Weather / news widgets | m13 E17 | m13 E17 | – | – | – | – | – | – | – | – | – | – | · | · | · | · | · | m13 |
| **U20** Offline / PWA | m14 | N8 | · | – | – | – | – | – | – | – | – | – | · | · | · | · | · | m14 N8 |
| **U21** Authorization between users (one user's data) | N20 | N20 | · | – | · | · | · | · | · | · | E16 | · | · | · | · | · | · | · |
| **U22** "Session ended" notice UX | – | · | N6 | E8 N9 | N4 | N5 | E4 N1 N7 | N2 | N3 | · | · | · | m1 | E5 | N12 | E6 | N1 | N8 |


`·` = applicable and uncovered, `–` = not applicable. A cell lists every spec that exercises that use case in that state.
Several `·` cells are low-risk or follow from a covered neighbour; the ranked list below says which ones matter.

## 5. Counts

22 use cases x 18 states = 396 cells.

| | Real stack | Mocks only | Uncovered | Not applicable |
|---|---|---|---|---|
| Before this change (E and m evidence) | 43 | 21 | 242 | 90 |
| After (E, N and m) | 102 | 14 | 190 | 90 |

The 59 cells that became real-stack covered include 7 that were mocks-only before (the mock stays as the fast check). The
count is of cells, not of risk: the three biggest holes of the old picture (a session ended by someone else, a write that
meets an expired or dead session, and one user reading another's data) are now watched on the real stack.

## 6. What the new specs run, and how long

`real-stack-sessions.spec.ts` (14 tests), `real-stack-account.spec.ts` (6), `real-stack-trips.spec.ts` (4), `real-stack-collab.spec.ts` (3, QA-02: three trips, three invitations; written and type-checked without a stack, its first green run is CI's), run with
`real-stack-journeys.spec.ts` (11) in one CI step, Chromium, `--workers=1 --retries=0`, after a `restart-backend` (clean per-IP budgets) and
before another one for the contract specs (which burn about 35 of the 60 per-IP trip creations; the new specs create about
14). Timings on the local stack (Keycloak 26.8.1 start-dev on this machine): journeys 81 s, sessions 259 s, account 34 s,
trips 12 s: **about 6.5 minutes** for the step; the longest tests wait for real time to pass (token expiry, idle and
maximum SSO lifetime, clock skew: 20 to 50 s each). 35 of 35 pass. The fast ones were repeated five times each (65 runs, no
failure; a repeat run that creates trips needs `restart-backend` between rounds, or the 60 per hour per IP budget answers 429).

## 7. Findings from the real stack

| Id | Finding | Evidence | State |
|---|---|---|---|
| F1 | A person whose Keycloak account was deleted (admin clean-up, purge) and who signs up again with the same address gets a NEW Keycloak subject; the app, which never merges accounts by e-mail, answers `409 email_conflict` to every call and the dashboard says "We couldn't load your trips ... check your connection" forever. No path out without an operator. | `real-stack-sessions:3` | open (needs a product decision: who resolves the conflict, with what proof, and an honest message) |
| F2 | After the session ended, the editor keeps the typed text and says "Your latest changes are not saved yet / Sign in again to keep saving", but following Sign in is a full-page trip to Keycloak: the unsaved edit is lost. | `real-stack-sessions:7` | open (keep a draft across the login, as the sign-up flow keeps its return-to) |
| F3 | Cross-tab sign-in: the second tab's navbar switched to "Sign out" while the dashboard under it still asked the user to sign in and never loaded the trips (the `loaded` guard was not reset on sign-out). | `real-stack-sessions:10` | **fixed** in commit "Reload the dashboard when another tab signs in..." (regression test = the same spec) |
| F4 | RI-01: an access token issued before an account recovery kept working on the data routes after it (403 before the recovery, 200 after). | `real-stack-account:4` | **closed on main** (PR #48, `tokens_valid_after`, 401 `token_revoked`); the spec now asserts it and that the owner signs in with the new password. Note the epoch compares whole seconds, so a token minted in the second of the recovery is accepted (by design; the test waits two seconds). |
| F5 | ID-D01: after the e-mail changes in Keycloak (A to B), a token issued before the change still puts A back in the app's `users.email` when it arrives after the newer one; the claims are applied in arrival order. | `real-stack-account:5` | **open** (pinned with a `known-gap` annotation; the audit asks for a versioned attribute) |
| F6 | ID-D02: a verification code mailed to A confirmed with a token for B. | `real-stack-account:6` | **closed on main** (PR #48): refused with 400 and B stays unverified; the spec is the regression |
| F7 | ID-D05: the "you must register another passkey first" rule is only the page. A direct `kc_action=delete_credential:<id>` removed the last passkey of a passkey-only account on the real realm (the account is then recoverable only by the e-mail code). | `real-stack-account:1` | **open** (pinned; not enforceable by static realm config; page hardened and an opt-in realm switch added, UNVERIFIED: `docs/design/PASSKEY-LAST-DELETE.md`) |
| F8 | ID-D06: unsharing and sharing again republished the same `public_slug`; there was no revocation of a link. | `real-stack-trips:2` | **fixed in code, e2e unverified here** (every visibility change rotates the slug in the same `UPDATE`, and `POST /api/trips/:id/share/revoke` (Revoke link) makes the trip private and replaces the slug in one step; the spec asserts the first, the revoked and the re-shared links as 404, 404 and 200; not run against the real stack in this change) |
| F9 | The dashboard modal's double click on Create (marked `test.fixme` in the mocked `trips.spec.ts` as a duplicate-trip bug) creates one trip on the real stack. | `real-stack-trips:4` | not a bug; the fixme in the mocked spec can be revisited |
| F10 | With refresh-token rotation on, reloading one tab revoked the SSO session of every tab of the browser (the other tab's next refresh was answered 400, reuse detection ended the session, both tabs showed the notice); `SESSION-MANAGEMENT.md` said rotation was safe because tabs do not share tokens. Seen 4 of 4 on Keycloak 26.6.1 with the code of `914441c`. | `real-stack-sessions:9` | **gone** on main + Keycloak 26.8.1 (the same spec now passes: both tabs keep refreshing after the reload). Which of the two changes did it was not isolated. |

Also verified, not findings: the backend is stateless, so the access token of a disabled or deleted user is accepted until it
expires (`real-stack-sessions:2`, `:3`; the SLA the audit ID-D03 asks for is a decision, not a bug); `DELETE sessions/{id}`
ends exactly one of two devices (`:1`); idle and maximum SSO lifetimes end the session in Keycloak and the app says so once
(`:4`, `:5`); a write whose renewal fails for a moment is retried once and saved once (`:6`); offline past the token's expiry
loses nothing (`:8`); keycloak-js corrects a device clock 10 minutes ahead or behind (`:12`); a password change ends the
other device's session and keeps the current one (`account:2`); another user's trip tree answers 404 on all 18 routes tried
(`trips:1`).

Test-infrastructure finding (not the app): the old `withRealm` restored realm settings in a `finally` with the test's
request context and a master token that lives 60 s, so a test that timed out, or ran longer than a minute, could leave the
shared realm with an 8 s access token for every later test. Fixed: restore with its own context and a fresh token, repeated
by an `afterEach` (`cleanupRealStack`), which also deletes every user the test created.

## 8. Ranked gaps (what is still not watched on the real stack)

Ranked by (likelihood x damage) for a trip planner whose sign-in is the product. Items marked (audit) come from
`docs/audits/2026-10-15-*` and `2026-10-16-*`.

1. **Account recovery of an already-verified account while an older session exists, and a partially applied recovery**
   (reset applied, response lost; the third session DELETE fails; a session created between the list and the delete)
   (audit IAM-B02, "recovery partially applied"). Needs fault injection between the backend and Keycloak (a small proxy).
2. **Keycloak down or slow while signed in, on the real stack** (S13). Only the fake IdP covers it. Needs a
   `restart-keycloak`/pause hook in the CI scripts; the app's promise ("kept, never logged out") is the most valuable one
   to watch.
3. **Backend down, 5xx and 429 for the data routes on the real stack** (S14): only 401/403/422/404/429-for-creation are
   real. Needs `registration-stack.sh stop-backend`/`start-backend`.
4. **The e-mail ping-pong (F5), the last-passkey rule (F7), republished links (F8), the deleted-user conflict (F1)**: each
   has a pinned spec; they become real fixes plus a flipped assertion.
5. **Stale UI after the session ends**: a late `/users/me` or profile response re-painting the greeting while the page is
   anonymous (audit "browser deep validation", item 6); back/forward cache restore for real (audit); `pageshow` is only
   synthetic in the fakes.
6. **Real authenticators**: a passkey on a physical key, a synced passkey, user verification refused, device lost
   (audit ID/UV rows). The CDP virtual authenticator cannot say anything about them; this stays a manual checklist.
7. **Search with the user's own trips on the real API**, **weather/news** (third-party) and **offline/PWA of the
   authenticated pages** (the service worker is blocked in these specs on purpose; `qa-sw` covers the demo pages on a
   production build).
8. **Concurrent edits of the same trip** (two tabs reordering, interleaved inserts: the audit reproduced duplicate
   positions with a real database) and `Idempotency-Key` (not implemented): the 404 and "deleted elsewhere" paths are real now
   (`trips:3`), the write races are not.
9. **Expired or reused links of Keycloak itself** ("login attempt timed out", the already-logged-in page after a stale tab):
   `journeys:6` covers one entry; the expired action link and the e-mail change link have no spec.
10. **Cross-browser**: all of this is Chromium (the CDP virtual authenticator); Firefox and WebKit run the IdP specs
    only. Session behaviour on Safari (ITP, the blind iframe, G7) is mock-only.

## 9. The strict fakes

An audit (`docs/audits/2026-10-15-test-assurance.md`, TA-01) showed that the API fakes answered 200 `{success:true}` to any
route or verb they did not model (a POST to an invented route, a DELETE on `/users/me`), so a typo could stay green. They
now answer **599 `mock_unmodelled`**, record the request in `calls.violations` (`store.violations`), and fail the running
test with a soft assertion unless the spec passes `allowUnmodelled: true` (`tests/e2e/fixtures/unmodelled.ts`,
`fake-strictness.spec.ts`; see TEST-FIDELITY.md). Measured on the 29 hermetic specs that use the fakes (Chromium): 37 of 496
tests failed after the change, all for one reason (`long-identity.spec.ts` opens the verification screen, which posts
`/auth/email-verify/request`, a route `mockApi` never modelled), fixed by modelling it with `mockAuthFlows`, not by relaxing
an assertion; afterwards 459 of 459 pass (the baseline had 6 flaky failures that did not reproduce), and the phone projects
pass. `mockApi` also gained the GET list routes of the real backend and a per-shape verb allowlist. **Not done:** the
Keycloak fakes (`mockKeycloak`, `mockSessionIdp`) still answer `{}` to realm URLs they do not know; WebKit and Firefox
projects were not run here.
