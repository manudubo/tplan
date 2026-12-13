/**
 * The path the built site is served under (Vite `base`).
 *
 * Default: /tplan/ (GitHub Pages, config/deploy-defaults.json appBasePath). The self-hosted
 * frontend (docs/design/FRONTEND-SAME-ORIGIN.md) builds with VITE_BASE=/ because Caddy serves it at
 * the root of the same origin as the API and Keycloak. FRONTEND_BASE_PATH is accepted too, so the
 * kit's .env name works as is; VITE_BASE wins when both are set.
 *
 * An unset or blank variable means "use the default" (an empty GitHub secret expands to ""), so the
 * root must be written as "/". The value is normalised to start and end with "/" and validated:
 * it is baked into every asset URL and the service worker scope, so a typo must fail the build.
 */
export const DEFAULT_BASE = '/tplan/';

const SEGMENT = '[A-Za-z0-9._~-]+';
const BASE_RE = new RegExp(`^/(?:${SEGMENT}/)*$`);

export class BasePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BasePathError';
  }
}

export function resolveBase(env: Record<string, string | undefined>): string {
  const source = env['VITE_BASE']?.trim() ? 'VITE_BASE' : env['FRONTEND_BASE_PATH']?.trim() ? 'FRONTEND_BASE_PATH' : null;
  if (source === null) return DEFAULT_BASE;
  let value = env[source]!.trim();
  if (!value.startsWith('/')) value = `/${value}`;
  if (!value.endsWith('/')) value = `${value}/`;
  if (!BASE_RE.test(value) || value.split('/').some((s) => s === '.' || s === '..')) {
    throw new BasePathError(
      `${source}="${env[source]}" is not a valid base path: use "/" or a path like "/tplan/" ` +
        '(letters, digits, . _ ~ - only; no scheme, host, query or ..).',
    );
  }
  return value;
}
