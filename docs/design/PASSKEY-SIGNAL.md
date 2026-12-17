# Autofill audit and the WebAuthn Signal API

Owner questions (2026-10-21): (A) is browser autofill on at sign-in, following best practice?
(B) when a passkey is deleted from the account, can the site ask the device to drop it too?

Labels: **Verified** = observed here (repo code, static or mocked tests). **Documented** = stated by
a page I fetched (Chrome developer docs, MDN, Keycloak source on GitHub), not observed.
**Unverified** = needs real Keycloak or real devices. No Docker here, so nothing below ran against a
live Keycloak.

## A. Autofill

### Audit

Best-practice list: passkey autofill (`autocomplete="username webauthn"` on the username input,
`navigator.credentials.get({mediation:'conditional'})` after `isConditionalMediationAvailable()`),
username `autocomplete="username"`, password `current-password` (or `new-password`), `name`/`type`
as managers expect, never `autocomplete="off"` on credential fields, one-time codes
`one-time-code` + `inputmode=numeric`, `passwordrules` on new-password fields, the account repeated
in a split sign-in so a manager can save the right entry.

| Page | Field | Autocomplete before | Expected | Status |
|---|---|---|---|---|
| Keycloak `login-username.ftl` (e-mail step) | `#username` (`name=username`, `type=text`, `inputmode=email`) | `username webauthn` when conditional UI is on, else `username` | same | OK (was fine) |
| Keycloak `login.ftl` (combined form, unused by the realm) | `#username` / `#password` | `username webauthn` / `current-password` | same | OK |
| Keycloak `login-password.ftl` (password step) | `#password` (`name=password`, `type=password`) | `current-password` | `current-password` | OK |
| same page | account (username) | **absent**: no username in the form | hidden `autocomplete="username"` copy, read-only, no `name`, out of tab order | **Fixed** (`#username-hint`) |
| Keycloak `login-reset-password.ftl` | `#username` | `username` | `username` | OK |
| Keycloak `webauthn-authenticate` (passkey step, base page) | none (hidden fields, modal request) | n/a | n/a | n/a |
| Keycloak `webauthn-register.ftl` | none (label is generated, hidden field) | n/a | n/a | n/a |
| Keycloak update password (required action, base template) | `password-new`, `password-confirm` | `new-password` both | `new-password` (+ `passwordrules`) | OK; `passwordrules` **not added**: base template, would need a template override (low value: Safari only, policy is only min length 12) |
| Keycloak registration page (base fallback; sign-up runs in the app) | `#email` | `email` | `email` | OK; `firstName`/`lastName` have none (`given-name`/`family-name`): user-profile config, not touched |
| Keycloak OTP / verify-email pages | none exist (no OTP execution, `verify_email=false`; codes are app pages) | n/a | `one-time-code` | n/a, pinned absent |
| App `recover.html` step 1 | e-mail (`type=email`, `name=email`) | `email`, `inputmode=email` | same | OK |
| App `recover.html` step 2 | 6 code boxes | box 1 `one-time-code`, boxes 2-6 `off`, all `inputmode=numeric` | same (boxes 2-6 `off` on purpose: a whole-code autofill goes to box 1, `maxlength` unset) | OK |
| App `recover.html` step 2 | new password + confirm | `new-password`, no `passwordrules`, no account | `new-password`, `passwordrules`, account | **Fixed** (`passwordrules="minlength: 12; maxlength: 128;"`, hidden username) |
| App password-change dialog (profile) | code | `one-time-code`, numeric (shared `otpInput`) | same | OK |
| same | new password + confirm | as recover step 2 | as recover step 2 | **Fixed** |
| App e-mail verification (`verifyEmail.ts`) | 6 code boxes | as recover | same | OK |
| App dashboard OTP step (`dashboard.ts`) | single field | `one-time-code`, numeric, `type=text` | same | OK |
| App trip editor, search, dialogs | non-credential fields | `autocomplete="off"` | off is right there | OK |

Nothing in the theme or app puts `autocomplete="off"` on a credential field (pinned).

### Conditional UI and the passkey-last logic (race check, Verified with a stand-in)

`passkey-first.js` `ask()` calls `current?.abort()` before it creates its own `AbortController` and
before `navigator.credentials.get`, for every source (auto, panel, manual, conditional). A request
that was superseded ignores its own rejection (`if (current !== mine) return`). The conditional
request never carries `allowCredentials` (the passkey-last id is only for modal requests) and is
only started after `isConditionalMediationAvailable()` resolved true. After a cancelled modal request
and after "Use another account" the conditional request starts again. Rendered tests record the order
of requests and aborts: `conditional:start, conditional:abort, modal:start` (button), and
`modal:start, conditional:start` ("Use another account"); after a cancelled button request
`conditional:start` follows.

"Try another way" (the footer button on Keycloak's passkey step) leads to the password page, which has
`current-password` and now the account. The username page (where conditional UI lives) is the page
"Use another account" returns to; autofill restarts there (above). **Unverified:** that Safari/iOS and
Firefox show the autofill list, that password managers fill the hidden-username form as intended, and
how Chrome treats two passkey sheets in practice. Only real devices tell.

### Tests

- `tests/e2e/idp-autofill-static.spec.ts` (13, static): templates, captured Keycloak pages, and the
  conditional-UI contract in `passkey-first.js` (feature detection, abort-before-request, no
  `allowCredentials` on autofill, restart after cancel).
- `tests/e2e/idp-passkey-first-render.spec.ts` (+5, mocked WebAuthn in Chromium): token on the field,
  feature detection, no race, restart after cancel, "Use another account".
- `frontend/tests/autofill-attributes.test.ts` (10, vitest): every app field above plus a scan of the
  html and sources for `autocomplete="off"` on credential fields and for password fields without
  `new-password`/`current-password`.

## B. Can the site ask the device to forget a passkey? (WebAuthn Signal API)

### What it is

WebAuthn Level 3 adds three static methods on `PublicKeyCredential` (all return a promise):

| Method | Purpose |
|---|---|
| `signalUnknownCredential({rpId, credentialId})` | "the server does not know this credential": the authenticator may remove it. Needs no sign-in, no user list |
| `signalAllAcceptedCredentials({rpId, userId, allAcceptedCredentialIds})` | the complete list for one user; the provider may hide any stored passkey not in it and restore listed ones |
| `signalCurrentUserDetails({rpId, userId, name, displayName})` | new name/display name for the user's passkeys |

Ids and user id are base64url. `rpId` must be valid for the calling origin (`SecurityError` otherwise;
`TypeError` for a bad id). Available in secure contexts only. (Documented: Chrome developer docs, MDN.)

### Support (Documented, not tested here)

| Browser | State |
|---|---|
| Chrome / Edge 132+ (desktop; Google Password Manager applies signals, extension-based providers decide for themselves) | shipped |
| Safari 26 | The Chrome page lists it but also says "not yet implemented"; the repo's earlier research (`PASSKEY-CHOOSER.md`) found WebKit bug reports of calls that never resolve. Treat as **uncertain** |
| Firefox | not supported |
| MDN | "Limited availability", not Baseline |

I could not reach the W3C spec text or caniuse tables; the above is the Chrome and MDN pages plus
earlier repo research. Version numbers beyond "132" are not confirmed.

### What it can and cannot do

- The authenticator or provider **may** remove or hide the passkey. There is no guarantee and no UI
  guarantee; nothing tells the page what happened (the promise resolves with `undefined`).
- Google Password Manager **hides** passkeys not in an accepted list (restorable); an incomplete or empty
  `allAcceptedCredentialIds` hides valid passkeys. Wrong lists are a lockout risk, which is why only
  `signalUnknownCredential` (one id the server just rejected) is used here.
- It cannot delete anything from iCloud Keychain, Windows Hello or a hardware key unless that provider
  implements it. It is not a replacement for the user deleting the passkey in the device settings.
- It must be called from a page whose origin can claim the rpId. **Here the rpId is the Keycloak host
  and the app lives on `manudubo.github.io`**, so the app (profile page) cannot call it for these
  passkeys at all: only pages served by Keycloak can.

### Implemented: (1) `signalUnknownCredential` on "the server does not know this passkey"

Failure path (Documented, Keycloak `WebAuthnAuthenticator.action`): when the posted credential is not
valid for the user (`isValid` false, which includes a credential deleted from the account) or the user
handle matches no user, Keycloak answers with `WEBAUTHN_ERROR_USER_NOT_FOUND`
(`webauthn-error-user-not-found`) and renders the passkey error page (`webauthn-error.ftl`).
Signature or counter failures arrive through a different key (the `WebAuthnException` branch), so the
message key tells "unknown" from "failed".

- `webauthn-error.ftl` and `passkeys.ftl` (username page) compare Keycloak's message with
  `msg("webauthn-error-user-not-found")` in the page's locale and render
  `data-unknown-credential="true|false"` (on `#jp-passkey-error` / `#jp-passkey`).
- `passkey-first.js` records the credential id (and rpId) of every posted assertion in
  `sessionStorage` (`jp.passkey.posted`, five minutes, dies with the tab). On a page flagged
  unknown it calls `passkey-signal.js`: feature-detect `PublicKeyCredential.signalUnknownCredential`,
  validate the id (base64url) and rpId, call it, swallow any throw or rejection, never await it. It runs
  once per post and never changes the page. No Signal API: nothing happens.

Tests: `tests/e2e/idp-passkey-signal-unit.spec.ts` (24): stubbed API called with `{rpId, credentialId}`;
**not called** when the API is absent; sync throw and rejected promise swallowed (no unhandled
rejection); bad id/rpId never sent; storage expiry/corruption/throwing storage; once per post; the real
script on the captured error and username pages (signal sent with the posted id, not sent for another
failure, not sent when this tab posted nothing, no page error without the API or with a rejecting one,
the post is recorded on submit).

**Unverified (CI / real devices):** that live Keycloak 26.6.1 renders exactly
`webauthn-error-user-not-found` text on this path (the key comes from Keycloak's source on `main`; the
message text is the base theme's, compared in-template); that Keycloak's own passkey page posts with a
`submit` event so the id is recorded (the username page's own request does); and what Chrome does with
the signal (Google Password Manager should hide the passkey from the chooser). A live spec would
delete the credential server side (`kcAdmin.removeCredentials`), sign in with the virtual authenticator
and observe the signal through an init-script stub (the CDP virtual authenticator does not model it);
`idp-passkey-first.spec.ts` (e2) already builds that scenario.

### Implemented since (roadmap 02, 2026-12-17): (2) from the app, behind two switches

Option (b) below, without the CORS part: on the self-hosted build the app and Keycloak share the host, so the profile
page itself is a Keycloak-origin page. `GET /api/users/me/passkeys/ids` (only with `PASSKEYS_FROM_BACKEND`; service
account) returns `{userId, credentialIds, complete}`: `userId` is base64url of the UTF-8 `sub`, each id is the
`credentialId` of a WebAuthn credential's `credentialData`, normalized to base64url whatever alphabet Keycloak used,
and `complete` is false when any id could not be read. The page (`frontend/src/modules/passkeySignal.ts`, behind
`VITE_PASSKEY_SIGNAL`) sends `signalAllAcceptedCredentials` only when the list is complete, not empty, not shorter
than the passkeys on screen, for the signed-in user, and the page host is the Keycloak host; once per tab per list.
It also sends `signalUnknownCredential` for a passkey the app just deleted (the DELETE answers its WebAuthn id) and
`signalCurrentUserDetails` when the account's name or e-mail changed. Still **unverified** on a real Keycloak and a
real device: the `credentialData` encoding and that the user handle is base64url of the `sub`. Until checked the
switch stays off. The analysis below is kept as the record of why the guards are there.

### The original analysis: (2) `signalAllAcceptedCredentials` after a passkey is deleted in the account

Why not then, in order of weight:

1. **Origin.** The delete happens on the app's profile page (`manudubo.github.io`), but the rpId is the
   Keycloak host. The call would throw `SecurityError` there. It has to run on a Keycloak-origin page.
2. **The id list.** `GET /realms/japan-trip/account/credentials` copies `credentialData` unmasked
   (Documented in Keycloak's `ModelToRepresentation`; only `secretData` is stripped), and a WebAuthn
   credential's `credentialData` holds its `credentialId`, so the app could read the list without new
   backend privileges. **Unverified** against the real API: the encoding (base64url or not) and whether
   the user handle Keycloak registers (`userid`) is the encoding the signal needs. The existing code
   (`countCredentials`, `passkeyList.ts`) only reads `id`, `userLabel`, `createdDate`, where `id` is
   Keycloak's own UUID, **not** the WebAuthn credential id.
3. **Risk.** A wrong encoding or a partial list (paging, a credential type filter) hides valid passkeys
   on the device. That is a lockout for a feature whose benefit is cosmetic.

What a safe version needs (proposal, not built): a Keycloak-origin page that knows the user's full
list. Options: (a) after a successful sign-in or after the profile page's "add a passkey" action,
a Keycloak page in the flow (a small required action or the success interstitial) reads the list with
the **session** (no token), via a theme-side FreeMarker model or a tiny provider; (b) a backend endpoint
`GET /api/me/passkeys/ids` using the worker client (`japan-trip-worker`, view-users) returning
`{userId, credentialIds}` in base64url, called from a Keycloak-origin page with CORS and a short-lived
token. Both need real-Keycloak and real-device testing and a decision on false-hide risk
(only ever send a list verified complete; never send an empty list). Until then, deleting the passkey
in the account leaves a copy on the device; the next sign-in attempt with it reaches (1), and the user
can remove it in the device's passkey settings.

`signalCurrentUserDetails` was not considered: the theme does not change user names.

## Files

`keycloak/themes/japan-trip/login/`: `resources/js/passkey-signal.js` (new), `passkey-first.js`,
`webauthn-error.ftl`, `passkeys.ftl`, `login-password.ftl`, `theme.properties`;
`frontend/src/auth/passwordRules.ts`, `pages/recoverView.ts`, `modules/passwordChangeDialog.ts`.
