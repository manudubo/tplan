/**
 * Where the verification tooling of scripts/verify/ may send a request: only the LOCAL stack.
 *
 * Allowed: http(s) to localhost, 127.0.0.1 or [::1], or to a single-label CI service name that the caller lists in
 * VERIFY_SERVICE_HOSTS (comma-separated, e.g. "backend,frontend,keycloak" on a CI service network). Anything with a
 * dot in the host (a public name, a tailnet name, a LAN IP), credentials in the URL, another scheme or whitespace is
 * refused. local-verify.sh applies the same rule in bash before it prints or runs anything; this copy guards the
 * node helpers when they are called on their own.
 */

export const LOOPBACK_HOSTS = Object.freeze(['localhost', '127.0.0.1', '[::1]']);
const SERVICE_NAME = /^[a-z][a-z0-9-]{0,62}$/;

/** The service names of VERIFY_SERVICE_HOSTS that are single DNS labels; anything else is dropped. */
export function serviceHosts(csv = process.env.VERIFY_SERVICE_HOSTS ?? '') {
  return csv
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => SERVICE_NAME.test(s));
}

export function isLocalUrl(raw, services = serviceHosts()) {
  if (typeof raw !== 'string' || raw === '' || /[\s\\]/.test(raw)) return false;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (LOOPBACK_HOSTS.includes(host)) return true;
  return SERVICE_NAME.test(host) && services.includes(host);
}

export function assertLocalUrl(raw, label, services = serviceHosts()) {
  if (!isLocalUrl(raw, services)) {
    throw new Error(
      `${label} is not a local target, refused: only localhost, 127.0.0.1, [::1] or a CI service name listed in VERIFY_SERVICE_HOSTS`,
    );
  }
  return raw;
}
