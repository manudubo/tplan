/**
 * WebAuthn Signal API from the app (roadmap 02, docs/design/roadmap/02-passkeys-signal-api.md). Loaded only with
 * VITE_PASSKEY_SIGNAL on (modules/passkeySignalFlag.ts), on demand from the profile page.
 *
 * Three calls, each a hint to the device's passkey manager and never a promise that it acts on it:
 * - `signalCurrentUserDetails`: the account's current user name and display name, when they differ from the last ones
 *   this browser sent (so a change of name or e-mail reaches the chooser's label).
 * - `signalAllAcceptedCredentials`: the complete list of the account's WebAuthn ids, after the profile lists the
 *   passkeys. Only from the backend's list (GET /users/me/passkeys/ids, PASSKEYS_FROM_BACKEND on), only when the server
 *   says the list is complete, never empty and never shorter than the list on screen: a list with a hole makes Google
 *   Password Manager hide a valid passkey (docs/design/PASSKEY-SIGNAL.md, section B).
 * - `signalUnknownCredential`: the WebAuthn id of a passkey the backend just deleted (DELETE /users/me/passkeys/:id).
 *   The login theme sends the same signal when Keycloak rejects a passkey (passkey-signal.js).
 *
 * Guards shared by the three, each a reason the call is skipped:
 * - the browser lacks the method (feature detection: no throw, nothing on the page);
 * - the rpId (the Keycloak host, the realm's default) is not this page's host: on GitHub Pages the app is another origin
 *   and the browser would throw SecurityError. Only the self-hosted, same-origin build gets past this;
 * - the same signal was already sent (storage marker; a hash, never the names or ids in clear).
 * The promise is never awaited and every throw or rejection is swallowed: nothing on the page depends on it.
 *
 * Unverified on real devices: that Keycloak registers the user handle as the UTF-8 bytes of the user id (`sub`),
 * base64url. If it does not, the manager matches no passkey and ignores the signal (no harm, no effect).
 */

export const SIGNAL_SENT_KEY = 'jp.passkey.signal.details';

export const SIGNAL_ACCEPTED_KEY = 'jp.passkey.signal.accepted';

export type SignalOutcome = 'sent' | 'no_passkeys' | 'no_user' | 'unsupported' | 'other_origin' | 'already_sent';

/** Why the accepted list was or was not sent (the first five as in SignalOutcome). */
export type AcceptedOutcome =
  | SignalOutcome
  | 'not_served' // the backend does not serve the ids (PASSKEYS_FROM_BACKEND off) or its list was not the one on screen
  | 'incomplete' // the server could not read every id
  | 'shorter_than_listed' // fewer ids than passkeys on screen: something is missing, send nothing
  | 'other_user' // the user handle is not this account's
  | 'bad_id';

export type UnknownOutcome = 'sent' | 'unsupported' | 'other_origin' | 'bad_id';

/** What GET /users/me/passkeys/ids answers (client.ts listMyPasskeyIds). */
export interface AcceptedIds {
  userId: string;
  credentialIds: string[];
  complete: boolean;
}

export interface SignalUser {
  /** Keycloak user id (`sub`): the WebAuthn user handle Keycloak registers. */
  id: string;
  /** Keycloak user name (`preferred_username`): the passkey's `user.name`. */
  username: string;
  /** Full name, or the user name when the token has none. */
  displayName: string;
}

interface SignalDetails {
  rpId: string;
  userId: string;
  name: string;
  displayName: string;
}

type SignalCall<T> = (options: T) => Promise<void> | void;

type SignalApi = {
  signalCurrentUserDetails?: SignalCall<SignalDetails>;
  signalAllAcceptedCredentials?: SignalCall<{ rpId: string; userId: string; allAcceptedCredentialIds: string[] }>;
  signalUnknownCredential?: SignalCall<{ rpId: string; credentialId: string }>;
} | undefined;

type MarkerStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface SignalEnv {
  keycloakUrl: string;
  pageUrl: string;
  api: SignalApi;
  /** Per tab (sessionStorage): the accepted list is sent once per tab for the same list. */
  storage: MarkerStorage | null;
  /** Per browser (localStorage): the user details are sent again only when they change. Falls back to `storage`. */
  lasting?: MarkerStorage | null;
}

function defaultEnv(keycloakUrl: string): SignalEnv {
  let storage: Storage | null = null;
  let lasting: Storage | null = null;
  try { storage = window.sessionStorage; } catch { storage = null; }
  try { lasting = window.localStorage; } catch { lasting = null; }
  return {
    keycloakUrl,
    pageUrl: window.location.href,
    api: (globalThis as { PublicKeyCredential?: SignalApi }).PublicKeyCredential,
    storage,
    lasting,
  };
}

/** FNV-1a (32 bit, hex) of a marker: the storage keeps this, never the names or the ids themselves. */
export function markerHash(text: string): string {
  let h = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) {
    h ^= byte;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** A WebAuthn id or user handle as the Signal API takes it: base64url without padding, 16..1023 bytes for an id. */
const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]{22,1364}$/;
const USER_HANDLE_RE = /^[A-Za-z0-9_-]{1,86}$/;

function seen(store: MarkerStorage | null | undefined, key: string, marker: string): boolean {
  try { return store?.getItem(key) === marker; } catch { return false; }
}

function remember(store: MarkerStorage | null | undefined, key: string, marker: string): void {
  try { store?.setItem(key, marker); } catch { /* best effort */ }
}

/** Call a Signal API method without ever letting it reach the page: no await, every throw and rejection swallowed. */
function fire<T>(api: SignalApi, method: SignalCall<T>, options: T): void {
  try {
    const result = method.call(api, options);
    if (result && typeof (result as Promise<void>).catch === 'function') (result as Promise<void>).catch(() => {});
  } catch {
    // A browser that refuses (SecurityError, TypeError) changes nothing on the page.
  }
}

/** The rpId when this page may claim it (same host as Keycloak), else null. */
function sameOriginRpId(env: SignalEnv): string | null {
  const rpId = hostOf(env.keycloakUrl, env.pageUrl);
  return rpId && rpId === hostOf(env.pageUrl) ? rpId : null;
}

/** base64url (no padding) of the UTF-8 bytes of `text`. */
export function base64UrlOfUtf8(text: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function hostOf(url: string, base?: string): string | null {
  try { return new URL(url, base).hostname.toLowerCase(); } catch { return null; }
}

export function signalCurrentUserDetails(user: SignalUser, passkeyCount: number, keycloakUrl: string, env: SignalEnv = defaultEnv(keycloakUrl)): SignalOutcome {
  if (passkeyCount <= 0) return 'no_passkeys';
  const name = user.username.trim();
  const displayName = user.displayName.trim() || name;
  if (user.id.trim() === '' || name === '') return 'no_user';
  const signal = env.api?.signalCurrentUserDetails;
  if (typeof signal !== 'function') return 'unsupported';
  const rpId = sameOriginRpId(env);
  if (!rpId) return 'other_origin';

  // Per browser: sent again only when the name or the e-mail (the user name) changed since the last time.
  const store = env.lasting === undefined ? env.storage : env.lasting;
  const marker = markerHash(JSON.stringify([user.id, name, displayName]));
  if (seen(store, SIGNAL_SENT_KEY, marker)) return 'already_sent';
  fire(env.api, signal, { rpId, userId: base64UrlOfUtf8(user.id), name, displayName });
  remember(store, SIGNAL_SENT_KEY, marker);
  return 'sent';
}

/**
 * After the profile listed the passkeys: tell the manager the complete list of ids the account accepts. `accepted` is
 * the backend's answer (null: it does not serve one), `listedCount` the passkeys on screen and `userIdOfToken` the
 * signed-in account's id (`sub`), which must be the user handle the server sent.
 */
export function signalAllAcceptedCredentials(
  accepted: AcceptedIds | null,
  listedCount: number,
  userIdOfToken: string,
  keycloakUrl: string,
  env: SignalEnv = defaultEnv(keycloakUrl),
): AcceptedOutcome {
  if (!accepted) return 'not_served';
  if (listedCount <= 0 || accepted.credentialIds.length === 0) return 'no_passkeys';
  if (!accepted.complete) return 'incomplete';
  if (accepted.credentialIds.length < listedCount) return 'shorter_than_listed';
  if (!USER_HANDLE_RE.test(accepted.userId) || userIdOfToken.trim() === '' || accepted.userId !== base64UrlOfUtf8(userIdOfToken)) return 'other_user';
  if (!accepted.credentialIds.every((id) => CREDENTIAL_ID_RE.test(id))) return 'bad_id';
  const signal = env.api?.signalAllAcceptedCredentials;
  if (typeof signal !== 'function') return 'unsupported';
  const rpId = sameOriginRpId(env);
  if (!rpId) return 'other_origin';

  const ids = [...new Set(accepted.credentialIds)];
  const marker = markerHash(JSON.stringify([accepted.userId, [...ids].sort()]));
  if (seen(env.storage, SIGNAL_ACCEPTED_KEY, marker)) return 'already_sent';
  fire(env.api, signal, { rpId, userId: accepted.userId, allAcceptedCredentialIds: ids });
  remember(env.storage, SIGNAL_ACCEPTED_KEY, marker);
  return 'sent';
}

/** After the backend deleted a passkey: its WebAuthn id (from the DELETE answer) is one the server no longer knows. */
export function signalUnknownCredential(credentialId: unknown, keycloakUrl: string, env: SignalEnv = defaultEnv(keycloakUrl)): UnknownOutcome {
  if (typeof credentialId !== 'string' || !CREDENTIAL_ID_RE.test(credentialId)) return 'bad_id';
  const signal = env.api?.signalUnknownCredential;
  if (typeof signal !== 'function') return 'unsupported';
  const rpId = sameOriginRpId(env);
  if (!rpId) return 'other_origin';
  fire(env.api, signal, { rpId, credentialId });
  return 'sent';
}
