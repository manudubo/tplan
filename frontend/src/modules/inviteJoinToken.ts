/**
 * The token of an invite link someone opened (docs/design/INVITATIONS.md): `dashboard.html?join=<token>`.
 *
 * The dashboard reads it once at start, keeps it in this tab's sessionStorage and takes it out of the address at once,
 * so it does not stay in the history, a bookmark or a Referer. sessionStorage lives through the sign-in and the sign-up
 * at Keycloak in the same tab (and the e-mail code the app asks for after sign-up), so after either the dashboard finds it
 * again and joins. It is kept for an hour at most, and taken (removed) when the join is attempted, whatever the answer.
 *
 * Dependency-free and tiny: the dashboard imports it on every load; the words and the request (inviteJoin.ts) load only
 * when a token is pending.
 */

export const JOIN_PARAM = 'join';
export const PENDING_JOIN_KEY = 'tplan.pendingJoin';
export const PENDING_JOIN_MAX_MS = 60 * 60 * 1000;
export const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

interface Pending {
  token: string;
  at: number;
}

function read(storage: Storage, now: number): Pending | null {
  try {
    const raw = storage.getItem(PENDING_JOIN_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<Pending>;
    if (typeof p.token !== 'string' || !INVITE_TOKEN_RE.test(p.token) || typeof p.at !== 'number' || now - p.at > PENDING_JOIN_MAX_MS || p.at > now) {
      storage.removeItem(PENDING_JOIN_KEY);
      return null;
    }
    return { token: p.token, at: p.at };
  } catch {
    return null;
  }
}

/**
 * Move `?join=` from the address into this tab's storage. Returns true when a token is pending afterwards (the one in the
 * address, or one kept from before the sign-in). A malformed value is dropped from the address and ignored.
 */
export function captureJoinToken(
  win: Pick<Window, 'location' | 'history' | 'sessionStorage'> = window,
  now: number = Date.now(),
): boolean {
  const url = new URL(win.location.href);
  if (url.searchParams.has(JOIN_PARAM)) {
    const token = url.searchParams.get(JOIN_PARAM) ?? '';
    url.searchParams.delete(JOIN_PARAM);
    win.history.replaceState(win.history.state, '', url.toString());
    if (INVITE_TOKEN_RE.test(token)) {
      try {
        win.sessionStorage.setItem(PENDING_JOIN_KEY, JSON.stringify({ token, at: now } satisfies Pending));
      } catch {
        // Storage refused (private mode quota): nothing pending, the link can be opened again once signed in.
      }
    }
  }
  return read(win.sessionStorage, now) !== null;
}

/** The pending token, removed from storage: a join is attempted once per opening of the link. */
export function takePendingJoin(storage: Storage = window.sessionStorage, now: number = Date.now()): string | null {
  const p = read(storage, now);
  try {
    storage.removeItem(PENDING_JOIN_KEY);
  } catch {
    // nothing to remove
  }
  return p?.token ?? null;
}
