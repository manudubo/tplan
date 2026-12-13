/**
 * WebAuthn Signal API from the app: `signalCurrentUserDetails` (roadmap 02, docs/design/roadmap/02-passkeys-signal-api.md).
 * Loaded only with VITE_PASSKEY_SIGNAL on (modules/passkeySignalFlag.ts).
 *
 * Tells the device's passkey manager the account's current user name and display name, so the chooser shows the right
 * label after a change. It never hides or deletes a passkey: `signalAllAcceptedCredentials` is left out on purpose
 * (the app only knows Keycloak's credential UUIDs, not the WebAuthn ids, and a wrong list hides valid passkeys:
 * docs/design/PASSKEY-SIGNAL.md). `signalUnknownCredential` lives in the login theme.
 *
 * Guards, each a reason the call is skipped:
 * - the account has no passkey in the list the profile just read;
 * - the browser has no `PublicKeyCredential.signalCurrentUserDetails`;
 * - the rpId (the Keycloak host, the realm's default) is not this page's host: on GitHub Pages the app is another origin
 *   and the browser would throw SecurityError. Only the self-hosted, same-origin build gets past this;
 * - the same details were already sent in this tab (sessionStorage).
 * The promise is never awaited and every throw or rejection is swallowed: nothing on the page depends on it.
 *
 * Unverified: that Keycloak registers the user handle as the UTF-8 bytes of the user id (`sub`), base64url. If it does
 * not, the manager matches no passkey and ignores the signal (no harm, no effect).
 */

export const SIGNAL_SENT_KEY = 'jp.passkey.signal.details';

export type SignalOutcome = 'sent' | 'no_passkeys' | 'no_user' | 'unsupported' | 'other_origin' | 'already_sent';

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

type SignalApi = { signalCurrentUserDetails?: (details: SignalDetails) => Promise<void> | void } | undefined;

export interface SignalEnv {
  keycloakUrl: string;
  pageUrl: string;
  api: SignalApi;
  storage: Pick<Storage, 'getItem' | 'setItem'> | null;
}

function defaultEnv(keycloakUrl: string): SignalEnv {
  let storage: Storage | null = null;
  try { storage = window.sessionStorage; } catch { storage = null; }
  return {
    keycloakUrl,
    pageUrl: window.location.href,
    api: (globalThis as { PublicKeyCredential?: SignalApi }).PublicKeyCredential,
    storage,
  };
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
  const rpId = hostOf(env.keycloakUrl, env.pageUrl);
  if (!rpId || rpId !== hostOf(env.pageUrl)) return 'other_origin';

  const marker = JSON.stringify([user.id, name, displayName]);
  try { if (env.storage?.getItem(SIGNAL_SENT_KEY) === marker) return 'already_sent'; } catch { /* no storage: send */ }
  try {
    const result = signal.call(env.api, { rpId, userId: base64UrlOfUtf8(user.id), name, displayName });
    if (result && typeof (result as Promise<void>).catch === 'function') (result as Promise<void>).catch(() => {});
  } catch {
    // A browser that refuses (SecurityError, TypeError) changes nothing on the page.
  }
  try { env.storage?.setItem(SIGNAL_SENT_KEY, marker); } catch { /* best effort */ }
  return 'sent';
}
