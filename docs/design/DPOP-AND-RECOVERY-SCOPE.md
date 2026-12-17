# DPoP, and narrowing the `travelmap-recovery` client

Status: analysis only, for the owner's go/no-go. **Update 2026-10-27: the owner chose recovery alerting over the realm spike (option c below); alerting (RECOVERY-ALERT-01, section 3.6 item 1) is delivered: structured events and counter in the backend, `logs-report.sh`, an optional alert hook and documented example timer units (`docs/SELF-HOSTING.md` "Recovery client alert"). The FGAP v2 spike (section 5, option b) remains optional and is not started.** No Terraform or Keycloak change follows from this document. **Update 2026-12-17: the owner asked for every roadmap ficha to be fully developed, which supersedes the DPoP "not now" of section 2.6. The log-only spike of section 2.6 is implemented and off (`DPOP_MODE`, `VITE_FEATURE_DPOP`); the proxy URL rule of section 2.5 item 3 is followed with `DPOP_PUBLIC_ORIGIN` first and `X-Forwarded-*` only from trusted proxies; the jti store is in memory. See `docs/security/dpop-log-only.md`.** Date: 2026-10-27. Task DESIGN-GEMINI-01, part 3 of 4. Source of the questions: `docs/audits/2026-10-26-AUDITORIA-GEMINI.md` sections 5.2 and 11 (phase 3 "DPoP (RFC 9449)", phase 2 "Fine-Grained Admin Permissions v2 for `travelmap-recovery`").

Tags: VERIFIED = read in this repo (file given); SOURCED = stated by a page I fetched or searched on 2026-10-27 (link given); ASSUMED = my inference; not verified = I tried and could not confirm. I could not run Keycloak here, so nothing below was tested against a live server.

## 1. Summary

* **DPoP:** Keycloak 26.4 and later support it on the server side. The browser side (`keycloak-js`) has a merged but, as far as I can tell, not yet released implementation. Against our actual threat model (tokens held in memory, 5-minute access tokens, rotating refresh tokens) DPoP removes one narrow attack, "stolen token replayed from another machine", and does not stop the attack that matters most for a SPA, "script running in the page uses the tokens". It costs a new verification layer in the backend, a proxy-aware URL check, and a replay cache. Value is low for the effort today.
* **`travelmap-recovery`:** Fine-Grained Admin Permissions v2 exists since Keycloak 26.2 and could in principle limit the client to a set of users. The audit's concrete plan (restrict it to a group `standard-travelers`, keeping `manu` and `admin` out) does not match the repo: no such group exists in Terraform, and FGAP v2 has had permission-enforcement bugs and advisories reported in 2026. The Terraform provider seems to support FGAP v2 only recently, and I could not confirm which provider version has which resource. Moderate value, real risk, and it must be tested on a throwaway realm first.

## 2. DPoP (RFC 9449)

### 2.1 What exists today (VERIFIED)

* Tokens live only in each document's memory (`docs/design/SESSION-ARCHITECTURE-DECISION.md` section 1). The frontend sends `Authorization: Bearer <access token>` (`frontend/src/api/client.ts` line 66).
* Access token lifespan is 5 minutes; refresh tokens rotate with reuse limit 1 (audit section 5.1, from `terraform/keycloak`). The backend checks `iss`, `aud`, `azp`, `exp`, `iat` and that the claim `typ` is `Bearer` (`backend/src/auth/keycloak.ts` lines 266 to 345). A `tokens_valid_after` epoch refuses tokens issued before a recovery.
* The client library is `keycloak-js ^26.0.0` (`frontend/package.json`). The realm runs Keycloak 26.8.1 (`.planning/NEXT-STEPS.md`; confirmation on the server is open item 5 there).
* There is no DPoP code, setting or test anywhere in the repo (grep).

### 2.2 Threat model

DPoP binds a token to a key pair held by the client: each API call carries a short-lived signed proof (`DPoP` header) naming the method, URL, time and a hash of the token. A thief who copies only the token cannot make calls.

| Attack | Without DPoP | With DPoP |
|---|---|---|
| Token copied from a log, a proxy, a screenshot, a crash report, a leaked HAR | Usable until it expires (5 minutes for access; refresh token rotation catches reuse) | Useless without the private key |
| XSS exfiltrates the tokens from page memory to an attacker server | Attacker replays them elsewhere for up to 5 minutes, or refreshes them | If the key is a non-extractable `CryptoKey`, the attacker cannot take the key. Tokens alone are useless |
| XSS uses the tokens in place, in the victim's tab, in real time | Works | **Still works**: the script can ask the browser to sign proofs while the tab lives |
| Malicious browser extension or compromised device | Works | Still works |
| Server-side token leak (our backend logs, Caddy logs) | Replay for up to 5 minutes | Useless without the key |

So DPoP converts "exfiltrate and use later, elsewhere" into "must act inside the victim's browser, while the tab is open". For an app whose tokens already exist only in memory and for 5 minutes, the part of the attack surface DPoP removes is small. It is a defence in depth, and the audit's "Phase 3, quarterly" placement is about right. It does not help against the stated residual risk of the audit (the recovery client), and it does nothing about XSS in general; CSP and the no-`innerHTML` rules do.

### 2.3 Keycloak 26.8.1 support (SOURCED)

* DPoP was a preview feature from Keycloak 23 and became fully supported in 26.4 (release notes https://www.keycloak.org/docs/26.4.7/release_notes/index.html and https://www.keycloak.org/2025/10/dpop-support-26-4). 26.8.1 is later than 26.4, so it is supported there: no per-version regression check was done (not verified).
* Enabling: client "Capability config" switch "Require DPoP bound tokens" (`dpop_bound_access_tokens`); when off, a client may send a proof and Keycloak issues a bound token, otherwise a Bearer one. Client policies with the `dpop-bind-enforcer` executor give finer control (https://www.keycloak.org/securing-apps/dpop).
* Public clients: both the access token and the refresh token are bound to the key, and the refresh request must carry a proof signed with the same key (same page). Our `frontend` client is public (PKCE), so this applies. The 26.4 notes also mention an option to bind only refresh tokens for public clients (search summary; not read in the notes themselves).
* Resource servers (our API): the guide states the proof key must match the thumbprint in the access token, a proof must be present, and the scheme is `DPoP` not `Bearer`. A nonce challenge (`DPoP-Nonce` header, `401`) is supported. It does not spell out the full list of checks or the accepted `iat` window; RFC 9449 section 4.3 is the list (ASSUMED sufficient).
* Terraform: whether the `keycloak_openid_client` resource in provider 5.10.0 (the version in `terraform/keycloak/.terraform.lock.hcl`) has an attribute for the DPoP switch: not verified. If it does not, the attribute `dpop_bound_access_tokens` can be set through the client's `extra_config` map (ASSUMED; the provider does expose `extra_config` for unmapped attributes, but I did not check the exact key).

### 2.4 `keycloak-js` support

* A pull request "Add DPoP support to keycloak-js" (keycloak-js #253) is **merged** into `main` on 2026-10-02 (SOURCED: https://github.com/keycloak/keycloak-js/pull/253, fetched 2026-10-27). It adds: a per-session key pair kept as non-extractable IndexedDB keys, proofs for token and refresh requests, a DPoP-aware `keycloak.fetch` helper, a `dpopConfig` init option (with `strictStorage`), key rotation on `clearToken()`, ES* and EdDSA only, no RSA.
* Release: the page does not name the keycloak-js release that contains it. A reviewer comment dated 2026-10-24 says a release was still pending. **So as of today no released `keycloak-js` has DPoP** (not verified against npm). Using it would mean waiting for a release, or pinning an unreleased commit, which this project should not do.
* Our code reads `keycloak.token` and builds the header itself (`api/client.ts`). Moving to DPoP means every API call must go through the library's fetch helper or through our own proof generator. The refresh path (`auth/keycloak.ts`) and the hidden iframe `check-sso` flow (the "checking session" step) both need to be tested with a bound token; whether DPoP works with the third-party-cookie fallback paths we have (Safari, Brave): not verified.
* Service worker: IndexedDB is available there, but API calls come from the page, not the worker (ASSUMED; `public/sw.js` was not re-read).

### 2.5 Backend verification cost

New middleware work in `backend/src/auth/keycloak.ts` and `middleware/auth.ts`:

1. Accept `Authorization: DPoP <token>` as well as `Bearer` (during migration); if the access token has a `cnf.jkt` claim, a proof is mandatory (otherwise an attacker could present a stolen bound token as `Bearer`); if there is no `cnf`, behave as today.
2. Parse the `DPoP` header JWT: `typ=dpop+jwt`, `alg` in an allow-list (ES256), embedded `jwk` public key with no private members, signature check with Web Crypto (the file already does RSA via Web Crypto; ECDSA P-256 is a second verifier).
3. Check `htm` equals the request method and `htu` equals the **public** URL. Here is the sharp edge: the backend sits behind Caddy and Tailscale Funnel on `/api/*` of the public host (`FRONTEND_MODE=selfhost`, same origin). The URL the client signs is the public one, while the backend sees an internal one. It must rebuild the public URL from configuration (the API origin env var), never from `Host` or `X-Forwarded-*` headers that a client can spoof; the existing `TRUSTED_PROXY_HOPS` logic (SEC-17) is about IPs, not URLs. Query strings are excluded by the RFC; path matching must be exact after normalisation.
4. `iat` within a small window (for example 60 s, the backend already tolerates 60 s skew), `ath` equals the base64url SHA-256 of the access token, JWK thumbprint (RFC 7638) equals `cnf.jkt`.
5. Replay: a `jti` cache with a TTL equal to the window. The backend runs as a single process, so an in-memory map (like `MemoryRateLimitStore`) is enough; a multi-instance or Workers deployment would need a shared store (the repo's earlier Workers/Neon code path is mentioned in comments; whether it is still deployed: not verified).
6. Optional server nonces: more state and one more round trip; skip unless required.
7. Tests: valid, wrong method, wrong URL, replay, expired `iat`, wrong `ath`, wrong key, bound token sent as Bearer, unbound token with a proof, `alg=none`/RSA/HMAC, oversize header. Roughly 150 to 250 lines of code and a similar amount of tests (ASSUMED).

Latency: one ECDSA verify per request on the hot path (about a fraction of a millisecond in Node; ASSUMED, not measured) plus the client-side signing per call. Compatibility: older Safari and WebView versions with partial Web Crypto/IndexedDB behaviour in private mode: not verified; `strictStorage` in keycloak-js suggests IndexedDB failure is a real case.

### 2.6 DPoP verdict

Not worth doing now. The risk it removes is already limited by memory-only tokens and 5-minute lifetimes; the library part is unreleased; the backend part has a proxy URL pitfall and a replay store. Revisit when `keycloak-js` ships a release with DPoP, as a short spike: enable "may send proof" (the non-enforcing mode) on a test client, verify proofs in the backend in log-only mode, and enforce only after a week of clean logs.

## 3. Narrowing `travelmap-recovery` with Fine-Grained Admin Permissions v2

### 3.1 Current state (VERIFIED)

`terraform/keycloak/main.tf` (about lines 451 to 480): client `travelmap-recovery`, confidential, service account only, `full_scope_allowed = false`, with exactly one role, `realm-management/manage-users` (resource `recovery_manage_users`, plus the scope mapping data source). The comment says why: Keycloak has no narrower built-in role that can reset a password. The same file (about lines 578 to 610) defines the optional `japan-trip-worker` client with the same role, off in production unless `create_worker_client` is set. The residual risk is documented in `docs/SELF-HOSTING.md` (table row "The backend can set passwords"): whoever controls the backend can reset any password in the realm, including the owner's.

What the recovery code needs from Keycloak (from the comment in `main.tf` and `backend/src/routes/recovery.ts`): look up a user by e-mail, set a password, drop the pending passkey required action, delete other credentials of an unverified account. All on `japan-trip` users.

### 3.2 What FGAP v2 is (SOURCED)

* Introduced in Keycloak 26.2, enabled per realm in Realm settings > Admin permissions (https://www.keycloak.org/2025/05/fgap-kc-26-2). The blog does not label it supported or preview and warns that automatic migration from v1 is not available.
* Resource types: users, clients, groups, roles. Permissions bind scopes on a resource type (all, or specific resources) to policies (https://adorsys.github.io/keycloak-config-cli/config/fine-grained-admin-permissions-v2/). Users scopes listed there: `view`, `manage`, `map-roles`, `manage-group-membership`, `impersonate`. Bug reports show a separate `reset-password` scope on the users resource type (https://issues.redhat.com/browse/RHBK-4011); the official scope list page was not readable in my fetch (the docs page is 688 KB and the relevant section did not load), so the exact scope names for 26.8.1: not verified.
* Group scopes: `view`, `manage`, `view-members`, `manage-members`, `manage-membership` (search summary, secondary source). A group permission with `manage-members` is the way to say "manage the users who belong to this group".
* The pattern "an admin who only manages members of one group" is a documented FGAP v2 use case. Whether a **service account user** can be the subject of the policy (user policy or role policy) and then act through the admin REST API without realm-management roles: not stated in the pages I read. Not verified.

### 3.3 Reported problems (SOURCED, read only as summaries, not verified at the source)

* A Red Hat issue reports that with FGAP v2 the endpoint that updates a user checks `manage` but not `reset-password`, so a delegated admin denied `reset-password` could still pass credentials in a user update (search result for https://bugzilla.redhat.com/show_bug.cgi?id=2539965 and related items; I did not open it).
* A 2026 advisory (CVE-2026-9099, https://access.redhat.com/security/cve/CVE-2026-9099) says that with FGAP v2 a group admin with `manage-members` on a low-privilege group could reparent a privileged group under it and then reset the members' passwords. Affected: 26.4 before 26.4.13 and 26.6 before 26.6.4 per the search summary. Whether 26.8.1 carries the fix: ASSUMED yes (version is higher), not verified. Another write-up names a second password-reset bypass (https://skycloak.io/blog/cve-2026-97177-keycloak-fgap-password-reset-bypass/), not read.
* Red Hat reports a 500 in the admin console after upgrading with group permissions but no user permissions (RHBK-4011).

Lesson: the exact feature we would lean on, "scoped password reset", is the area with the 2026 defects. A narrowing that has a bypass is worse than a documented broad role, because it creates false confidence.

### 3.4 Terraform provider support

* The repo uses the provider `keycloak/keycloak` locked at 5.10.0 (constraint `>= 5.9.0`; `terraform/keycloak/versions.tf` and the lock file).
* In the provider's GitHub: PR #1606 "add FGAPv2 admin permission resources and guard v1 resources" merged 2026-06-24; issue #1187 "Support Fine-Grained Permissions v2 (Keycloak 26.2)" closed 2026-06-24; PR #1761 "send admin_permissions_enabled when it is false" is open (opened 2026-10-20), which implies a realm attribute `admin_permissions_enabled` exists; issue #1444 "Unable to provision fine-grained permissions with group-policies on specific resources and built-in scopes" is open (SOURCED from the issue list, https://github.com/keycloak/terraform-provider-keycloak/issues?q=fine-grained+v2; titles only, I did not read the code). Pulumi's bridged docs show resources such as users and groups admin permissions.
* **Not verified:** whether 5.10.0 contains #1606 (the lock file does not say when 5.10.0 was released), the exact resource names and arguments, and whether the group-policy case in #1444 is the one we need ("service account in policy, scope on a group's members"). If the provider cannot express it, the fallback is REST calls from a script, which leaves part of the realm outside Terraform state (ASSUMED to be unwelcome in this project, where the realm is managed by Terraform).

### 3.5 Fit with this repo

* The audit proposes restricting the client to a group `standard-travelers`. **There is no such group.** `grep` finds no `keycloak_group` or default group in `terraform/keycloak/*.tf` (VERIFIED). Users are created by self-registration in the realm. To use a group-based scope we would first need: a group, a default-group assignment so every new user lands in it, a migration that adds all existing users, and the owner's own realm account kept **out** of it (default groups would add the owner at sign-up unless removed). The owner account and any other admin account in the `japan-trip` realm would have to be identified; the audit names `manu` and `admin`, but neither appears as a realm user in Terraform (only test users do), so I cannot tell what accounts exist on the server (not verified; it is a server fact).
* The master realm administrator is a different realm and is not reachable from `travelmap-recovery` at all (the client lives in `japan-trip`, and the admin console is behind Tailscale). So what the narrowing protects is: the owner's travel account and any other privileged account **inside** `japan-trip`. For a single-owner homelab, that is the one account that matters, but the attacker who controls the backend already reads that account's trips from the database. The gain is smaller than the audit suggests.
* Using FGAP v2 turns on a realm-wide switch (Admin permissions), creates a system client `admin-permissions` that cannot be imported, and changes how admin REST calls are authorised for all clients in the realm, including the `travelmap-recovery` calls that work today. The existing integration and recovery tests (`scripts/ci/registration-stack.sh`, REG-07 real-stack) would need to run against a realm with the switch on. Also the realm is imported with `import.sh --remove-stale-flows`: how the import treats the new attribute is not verified.
* Does FGAP v2 still require the `manage-users` client role? The service account would need either that role (which already grants everything, defeating the point) or none, with permissions only through policies. Whether the REST endpoints used by recovery (`GET /users?email=`, `PUT /users/{id}/reset-password`, credential deletion, required-action removal) are each covered by FGAP v2 scopes when the realm-management role is absent: not verified. That is the key question and only a test realm can answer it.

### 3.6 Cheaper alternatives (ASSUMED, same threat)

1. Keep `manage-users` but shrink the backend's exposure: the secret only in `.env` mode 600 (already), network-isolated Keycloak (already), the recovery endpoints already rate-limited (3 per hour per address, 10 per hour per IP; `docs/SELF-HOSTING.md`). Add an alert when more than N recovery confirmations happen per hour (OBS-03 style) and an owner-visible audit event (KC-EV-01 admin events, in progress). Detection costs little and works whatever Keycloak does.
2. Step-up for the owner account: KC-STEPUP-01 (backend requires `acr`) means a password reset alone would not unlock sensitive actions for a passkey-only owner. Not built.
3. Make the recovery flow not need to touch accounts that have a passkey and no password. ASSUMED a policy change in the backend: refuse recovery for accounts with a registered passkey unless the owner confirms by a second factor. This needs product work and a UX decision.

## 4. What I could not verify

* Whether any released `keycloak-js` contains DPoP (the merge is dated 2026-10-02; a release was pending on 2026-10-24).
* The Terraform attribute for the DPoP client switch in provider 5.10.0.
* The official FGAP v2 scope list for 26.8.1, service-account-as-policy-subject, and which Admin REST calls each scope covers.
* Which provider version contains the FGAP v2 resources, and their argument names.
* Whether the 2026 FGAP advisories are fixed in 26.8.1 (assumed from version numbers).
* The owner's real account names and group membership in the live `japan-trip` realm.
* Real-device behaviour of DPoP with the iframe and third-party-cookie fallback.

## 5. Recommendation

**DPoP: NO-GO for now.** Revisit after a `keycloak-js` release that contains DPoP, as a log-only spike (section 2.6). **Recovery scope via FGAP v2: NO-GO as a direct change; GO only for a time-boxed spike on a throwaway realm** that answers the three questions that decide it: can a service-account policy authorise lookup by e-mail, password reset, credential delete and required-action removal on members of one group with `manage-users` removed; does the provider 5.10.0 express it; and is 26.8.1 clean of the 2026 reset-password defects. Meanwhile do the cheaper detection items in section 3.6.

Exact owner decision needed: "Approve (a) postponing DPoP until `keycloak-js` releases it, and (b) a one-day FGAP v2 spike on a disposable realm (no change to the production realm, no Terraform apply), or (c) accept the documented `manage-users` residual risk and spend the effort on recovery alerting instead? Answer a+b, a+c, or other."
