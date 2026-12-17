/**
 * Per-account state this app keeps in the browser, and what happens to it when the account signs out
 * (SESS-AUDIT-09). Tokens are never stored (keycloak-js memory only); what is left is small and not a
 * secret, but on a shared browser it tells the next person which accounts used it. Keys are scoped by
 * the Keycloak subject, so they are matched by prefix: this also covers accounts that signed out
 * without a logout (session ended, tab closed).
 *
 * Leaf module (no imports): keycloak.ts calls it from logout(), passkeyCampaign.ts writes the cookie.
 */

/** localStorage prefixes of per-account keys: `<prefix><sub>` (or `<prefix><field>.<sub>`). */
export const USER_STORAGE_PREFIXES = [
  'travelmap.passkeyCampaign.', // passkey / password-backup campaign throttle (copy of the account preferences)
  'travelmap.emailVerified.', // "this address was verified" signal for the other tabs
  'travelmap.cooldown.email-verify.', // resend-code timer of the verification screen
  'travelmap.today.done.', // places ticked as done on the trip's Today card (modules/todayNow.ts), one key per trip
  'travelmap.queue.', // change queue (WP-11): the count of unsent changes per account (a loss check) and the last currency used
  'travelmap.verified.', // "this account's address was verified" hint (pages/dashboard.ts): lets the trips load start with the profile
  'travelmap.tz.', // time zone learned for a stop's coordinates (modules/stopZone.ts), for the Today clock
  'travelmap.hints.dismissed.', // dismissed day hints in a trip (V4-07, pages/trip-edit/views/dayHints.ts), one key per trip
  'travelmap.addplace.lastDay.', // the day last edited in a trip (WP-13, pages/trip-edit/lastDay.ts), one key per trip
  'travelmap.docs.', // trip documents (WP-19): the count of files kept on this phone per account (a loss check, and the sign-out warning)
  'travelmap.aiKey.', // the AI provider key the person asked this device to remember (WP-17, modules/ai/rememberedKey.ts): a SECRET, one per account
] as const;

/**
 * localStorage key prefix of the AI provider key the person chose to remember on this device (WP-17): `<prefix><sub>`. It
 * is the only secret this app keeps in the browser after the tab is gone, and only after an explicit opt-in. It is under
 * USER_STORAGE_PREFIXES, so a voluntary sign-out and an account deletion remove it (clearUserStorage); a session that
 * merely ends (401) leaves it, like the saved trip, because it belongs to the same person on the same device.
 */
export const AI_KEY_STORAGE_PREFIX = 'travelmap.aiKey.';

/**
 * IndexedDB database of the trip saved on this phone ("Save for the trip", WP-10: modules/offlineTrip/). It holds the
 * person's trip, notes, rates and forecast, so it follows the same rule as the keys above: a voluntary sign-out deletes
 * it, and so does `clearUserStorage()`. A session that merely ends (401) does NOT: the copy is what lets the same person
 * keep using the trip offline, and the store keeps one owner at a time (a different account that saves drops the
 * previous owner's copy). Never holds a token. Since WP-11 the same database holds the `outbox`: the changes made on the
 * phone that were not sent yet. A voluntary sign-out and an account deletion drop it with the rest (that is the person's
 * choice, and the sign-out dialog of the trip page says how many changes are waiting); a 401 never touches it, so the
 * queue survives the end of a session and is sent after the next sign-in.
 */
export const OFFLINE_DB_NAME = 'travelmap-offline';

/** localStorage key (per account) of how many unsent changes the outbox held last: `<prefix><sub>`. Under USER_STORAGE_PREFIXES. */
export const QUEUE_COUNT_KEY_PREFIX = 'travelmap.queue.count.';

/**
 * localStorage key (per account) of how many trip documents (WP-19: tickets, QR codes, PDFs the person attached on this phone)
 * the database held last: `<prefix><sub>`. Under USER_STORAGE_PREFIXES. It lets the sign-out ask first without opening
 * IndexedDB, and lets the trip page notice that the browser emptied the database. The documents themselves are in the
 * `documents` and `docblobs` stores of OFFLINE_DB_NAME: a voluntary sign-out and an account deletion delete them with
 * the database (the sign-out says how many go), a 401 never touches them.
 */
export const DOCS_COUNT_KEY_PREFIX = 'travelmap.docs.count.';

/**
 * IndexedDB database of the editor's changes kept on this device until the server has them (FP-01,
 * pages/trip-edit/outbox.ts). Same rule as the outbox above: a voluntary sign-out and an account deletion drop it, a 401
 * never touches it (the changes go out after the next sign-in). Holds trip text, never a token.
 */
export const EDITOR_OUTBOX_DB_NAME = 'tplan-editor-outbox';

/**
 * IndexedDB database of the DPoP key pair (roadmap ficha 04, auth/dpop.ts DPOP_DB_NAME; not imported, for the same chunk
 * reason as above). Holds a non-extractable private key, never a token; dropped with the rest so a new session gets a new key.
 */
export const DPOP_DB_NAME = 'tplan-dpop';

/** Delete the saved-trip database (fire and forget; storage may be missing or blocked: then there is nothing to delete). */
export function deleteOfflineDb(): void {
  for (const name of [OFFLINE_DB_NAME, EDITOR_OUTBOX_DB_NAME, DPOP_DB_NAME]) {
    try {
      if (typeof indexedDB !== 'undefined') indexedDB.deleteDatabase(name);
    } catch {
      // Blocked or throwing storage: nothing was written, nothing to delete.
    }
  }
}

/**
 * sessionStorage prefix of the editor's unsaved-work copy (F2, pages/trip-edit/draft.ts): `<prefix>v<n>.<tripId>`.
 * It holds trip text, never a token, lives only as long as the tab and is removed at sign-out.
 */
export const DRAFT_KEY_PREFIX = 'travelmap.tripDraft.';

/**
 * sessionStorage key of the "Plan with AI" route or draft kept in this tab (FP-09, pages/aiPlannerResume.ts). It holds the
 * request and the trip text, never the provider key or a token, lives only as long as the tab and is removed at sign-out.
 */
export const AI_RUN_KEY = 'travelmap.aiPlannerRun';

/**
 * sessionStorage key of whether the server runs the planner agent, for one account (pages/trip-edit/agent/availability.ts):
 * `{ a: <sub>, v: true|false }`. No key, no text: only the answer of GET /agent/status, so the editor asks once per tab.
 */
export const AGENT_STATUS_KEY = 'tplan.agentStatus';

/** Name prefix of the per-device passkey-nudge cookie: `pnk_<sub>`. */
export const PASSKEY_NUDGE_COOKIE_PREFIX = 'pnk_';
const PASSKEY_NUDGE_MAX_AGE_S = 30 * 24 * 60 * 60;

/** Forget the per-account localStorage keys. Storage can be blocked: then there is nothing to forget. */
export function clearUserStorage(): number {
  let removed = 0;
  try {
    const ls = window.localStorage;
    const keys: string[] = [];
    for (let i = 0; i < ls.length; i++) {
      const key = ls.key(i);
      if (key !== null && USER_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))) keys.push(key);
    }
    for (const key of keys) {
      ls.removeItem(key);
      removed++;
    }
  } catch {
    // Blocked or throwing storage: nothing was written, nothing to clear.
  }
  try {
    const ss = window.sessionStorage;
    const keys: string[] = [];
    for (let i = 0; i < ss.length; i++) {
      const key = ss.key(i);
      if (key !== null && (key.startsWith(DRAFT_KEY_PREFIX) || key === AI_RUN_KEY || key === AGENT_STATUS_KEY)) keys.push(key);
    }
    for (const key of keys) {
      ss.removeItem(key);
      removed++;
    }
  } catch {
    // Same: nothing to clear.
  }
  deleteOfflineDb();
  return removed;
}

/**
 * The cookie that records "this device was already nudged to create a passkey". Scoped to the app's
 * path (not the page directory the browser would otherwise pick) and `Secure` wherever the page is
 * served over https; plain http (localhost, tests) could not store a Secure cookie at all.
 *
 * Logout deliberately leaves it: the nudge is throttled per device for 30 days, and removing it on
 * sign-out would send the same person to Keycloak's passkey registration at every sign-in.
 */
export function passkeyNudgeCookie(userId: string): string {
  const base = ((import.meta.env.BASE_URL as string | undefined) ?? '/').replace(/\/?$/, '/');
  const secure = typeof window !== 'undefined' && window.location.protocol === 'https:' ? '; Secure' : '';
  return `${PASSKEY_NUDGE_COOKIE_PREFIX}${userId}=1; max-age=${PASSKEY_NUDGE_MAX_AGE_S}; Path=${base}; SameSite=Strict${secure}`;
}
