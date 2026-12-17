// WebAuthn Signal API, the one narrow use this theme makes of it (docs/design/PASSKEY-SIGNAL.md):
// when the SERVER says it does not know the passkey the browser just used, tell the device so
// it can hide or remove that passkey from its chooser.
//
//   PublicKeyCredential.signalUnknownCredential({ rpId, credentialId })
//
// Best effort in every sense: feature-detected (Chrome/Edge 132+; absent elsewhere), wrapped in
// try/catch, never awaited by the caller, never blocks or changes the sign-in UI. The device
// decides what to do with it (it may ignore it) and nothing here depends on the outcome.
//
// The id comes from the assertion this tab posted one page earlier, kept in sessionStorage
// (dies with the tab, expires after a few minutes) so a stale value is never signalled.
// Pure functions over objects handed in, like passkey-last.js.

import { isCredentialId } from './passkey-last.js';

const POSTED_KEY = 'jp.passkey.posted';
/** The failure page follows the post within seconds; anything older is not "the answer just posted". */
export const POSTED_TTL_MS = 5 * 60 * 1000;
const RP_ID = /^[A-Za-z0-9.-]{1,253}$/;

/**
 * The credential id (and rpId, when known) of the assertion this tab posted last.
 * @param {Storage|null} storage  sessionStorage (or a stand-in); null = nothing is remembered
 * @param {() => number} [now]
 */
export function createPostedAssertion(storage, now = Date.now) {
  const remove = () => {
    try {
      storage?.removeItem(POSTED_KEY);
    } catch {
      // nothing else to do
    }
  };
  return {
    key: POSTED_KEY,
    remember(id, rpId) {
      if (!isCredentialId(id)) return false;
      const entry = { id, t: now() };
      if (typeof rpId === 'string' && RP_ID.test(rpId)) entry.rp = rpId;
      try {
        if (!storage) return false;
        storage.setItem(POSTED_KEY, JSON.stringify(entry));
        return true;
      } catch {
        return false;
      }
    },
    /** { id, rpId? } or null (missing, corrupt, expired or from the future: removed). */
    read() {
      let raw;
      try {
        raw = storage ? storage.getItem(POSTED_KEY) : null;
      } catch {
        return null;
      }
      if (typeof raw !== 'string') return null;
      try {
        const e = JSON.parse(raw);
        const age = now() - e?.t;
        if (e && isCredentialId(e.id) && Number.isFinite(age) && age >= 0 && age <= POSTED_TTL_MS) {
          return { id: e.id, rpId: typeof e.rp === 'string' && RP_ID.test(e.rp) ? e.rp : undefined };
        }
      } catch {
        // fall through
      }
      remove();
      return null;
    },
    clear: remove,
  };
}

/** True when this browser implements signalUnknownCredential. */
export function canSignal(PublicKeyCredentialCtor) {
  return typeof PublicKeyCredentialCtor?.signalUnknownCredential === 'function';
}

/**
 * Tell the device the server does not know this credential. Fire-and-forget: returns at once
 * and never throws (a synchronous throw or a rejected promise are both swallowed).
 * @returns {boolean} whether a signal was sent (false: API absent, bad input)
 */
export function signalUnknownCredential({ PublicKeyCredential: ctor, rpId, credentialId }) {
  if (!canSignal(ctor) || !isCredentialId(credentialId) || typeof rpId !== 'string' || !RP_ID.test(rpId)) return false;
  try {
    const result = ctor.signalUnknownCredential({ rpId, credentialId });
    if (result && typeof result.catch === 'function') result.catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * On a page where the server just said it does not know the posted passkey: signal it, once.
 * @param {object} p
 * @param {boolean} p.unknown     the page says "unknown credential" (data-unknown-credential)
 * @param {ReturnType<typeof createPostedAssertion>} p.posted
 * @param {*} p.PublicKeyCredential
 * @param {string} p.hostname     rpId fallback: Keycloak's default relying party id is the host
 * @param {string} [p.rpId]       the rpId the page's own request carried, if any
 */
export function signalIfRejected({ unknown, posted, PublicKeyCredential: ctor, hostname, rpId }) {
  if (!unknown) return false;
  const entry = posted.read();
  posted.clear(); // once per post, whatever happens next
  if (!entry) return false;
  return signalUnknownCredential({ PublicKeyCredential: ctor, rpId: entry.rpId || rpId || hostname, credentialId: entry.id });
}
