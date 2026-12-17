// The passkey this browser used last, so the next passkey-first prompt can ask for THAT one
// (docs/design/PASSKEY-CHOOSER.md, PASSKEY-LAST-01).
//
// With no username the browser lists every discoverable passkey it holds for the relying
// party, across providers (Google Password Manager, iCloud Keychain, other devices...).
// A relying party cannot pick a provider, but it can name a credential: allowCredentials with
// one id makes the platform go straight to it (when it holds it). This file keeps that id.
//
// What is stored: the credential id (an opaque random value the server already sends to this
// browser in username-first sign-in, public by design) and its transports, in localStorage on
// the Keycloak origin, one entry per realm. No user name, e-mail, user id or user handle.
// The id is only ever used to build allowCredentials; it is never posted anywhere by this file.
// Clearing site data, "Use another account" or a rejected answer removes it.
//
// Pure functions over objects handed in (storage, clock), like passkey-device.js, so
// tests/e2e/idp-passkey-first-unit.spec.ts can table-test them without a browser.

export const LAST_VERSION = 1;
/** How long the remembered id is trusted after the last passkey sign-in or registration. */
export const LAST_TTL_DAYS = 180;
/** Credential ids are at most 1023 bytes (WebAuthn); base64url makes that 1364 characters. */
export const MAX_ID_LENGTH = 1364;

const DAY_MS = 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = DAY_MS;
const KEY_PREFIX = 'jp.passkey.last.';
/** Values of AuthenticatorTransport (WebAuthn Level 3); anything else is dropped. */
const TRANSPORTS = ['usb', 'nfc', 'ble', 'smart-card', 'hybrid', 'internal'];
/** The only fields an entry may have. Anything else makes it invalid (and it is dropped). */
const FIELDS = ['v', 't', 'id', 'tr'];
const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** localStorage key for a realm; unusual characters are replaced so the key stays plain. */
export function lastKey(realm) {
  const name = typeof realm === 'string' && realm.trim() ? realm.trim() : 'default';
  return KEY_PREFIX + name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
}

/** A credential id as the browser reports it (credential.id): non-empty base64url without padding. */
export function isCredentialId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_ID_LENGTH && BASE64URL.test(id);
}

/**
 * Transports as a clean list: from an array or from the comma separated string Keycloak's
 * registration form posts ("internal,hybrid"). Unknown names and duplicates are dropped.
 */
export function cleanTransports(input) {
  const list = Array.isArray(input) ? input : typeof input === 'string' ? input.split(',') : [];
  const seen = [];
  for (const item of list) {
    const name = typeof item === 'string' ? item.trim().toLowerCase() : '';
    if (TRANSPORTS.includes(name) && !seen.includes(name)) seen.push(name);
  }
  return seen;
}

function isValidEntry(e, nowMs, ttlMs) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
  if (Object.keys(e).some((k) => !FIELDS.includes(k))) return false;
  if (e.v !== LAST_VERSION) return false;
  if (typeof e.t !== 'number' || !Number.isFinite(e.t)) return false;
  if (e.t > nowMs + CLOCK_SKEW_MS) return false;
  if (nowMs - e.t > ttlMs) return false;
  if (!isCredentialId(e.id)) return false;
  if (e.tr !== undefined) {
    if (!Array.isArray(e.tr) || e.tr.length > TRANSPORTS.length) return false;
    if (cleanTransports(e.tr).length !== e.tr.length) return false;
  }
  return true;
}

/**
 * @param {object} [options]
 * @param {Storage|null} [options.storage]  localStorage (or a stand-in); null/undefined = no memory
 * @param {string} [options.realm]
 * @param {() => number} [options.now]      clock in epoch milliseconds
 * @param {number} [options.ttlDays]
 */
export function createLastCredential({ storage, realm = 'default', now = Date.now, ttlDays = LAST_TTL_DAYS } = {}) {
  const key = lastKey(realm);
  const ttlMs = ttlDays * DAY_MS;

  const removeItem = () => {
    try {
      storage?.removeItem(key);
    } catch {
      // nothing else to do
    }
  };

  /** { id, transports } or null. Invalid, expired or corrupt entries are removed. */
  function read() {
    let raw;
    try {
      raw = storage ? storage.getItem(key) : null;
    } catch {
      return null;
    }
    if (typeof raw !== 'string') return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      removeItem();
      return null;
    }
    if (!isValidEntry(parsed, now(), ttlMs)) {
      removeItem();
      return null;
    }
    return { id: parsed.id, transports: parsed.tr ?? [] };
  }

  return {
    key,
    read,
    /**
     * A passkey was just used or enrolled here. When the same id is remembered already and the
     * new call knows no transports (a sign-in does not report them), the known ones stay.
     * @returns {boolean} whether it was stored
     */
    remember(id, transports) {
      if (!isCredentialId(id)) return false;
      let list = cleanTransports(transports);
      if (!list.length) {
        const current = read();
        if (current && current.id === id) list = current.transports;
      }
      const entry = { v: LAST_VERSION, t: now(), id };
      if (list.length) entry.tr = list;
      try {
        if (!storage) return false;
        storage.setItem(key, JSON.stringify(entry));
        return true;
      } catch {
        return false; // quota, private mode, site data blocked
      }
    },
    /** The user moved to another account, or the passkey does not work: ask for any passkey again. */
    forget: removeItem,
  };
}

/**
 * The allowCredentials entry for a remembered credential, in the shape
 * navigator.credentials.get() takes (id as bytes) - or null when there is none.
 * Kept as plain base64url here; passkey-webauthn.js turns it into bytes.
 */
export function toAllowCredential(last) {
  if (!last || !isCredentialId(last.id)) return null;
  const entry = { id: last.id };
  const transports = cleanTransports(last.transports);
  if (transports.length) entry.transports = transports;
  return entry;
}

/**
 * Whether an answer obtained with allowCredentials is unusable by Keycloak's username page:
 * with no username typed it identifies the user by the user handle, and an authenticator may
 * leave it out when a single credential is allowed. The page then asks again without
 * allowCredentials (one more prompt beats a dead end).
 */
export function lacksUserHandle(credential) {
  const handle = credential?.response?.userHandle;
  return !handle || !handle.byteLength;
}
