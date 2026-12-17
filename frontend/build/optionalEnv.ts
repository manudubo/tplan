/**
 * Build-time switches the app reads as `import.meta.env.NAME`, in the dot form so the bundler can replace the whole
 * expression. Vite replaces the ones that are set. For one that is NOT set it keeps a copy of the whole env object in
 * every chunk that reads it (about 120 B gzip each, 19 reads in all), so `vite.config.ts` defines the unset ones as
 * `undefined`, which is what the code already sees. A switch that IS set (a .env file or the process environment) is
 * left to Vite, so the value the build was given is the value the app gets.
 *
 * A name missing from this list is not a bug, only a copy of the env object in the chunk; tests/vite-env-switches.test.ts
 * keeps the list equal to the names read in src/ so it does not drift.
 */
export const OPTIONAL_ENV = [
  'VITE_API_URL',
  'VITE_FEATURE_ADD_DEFAULT',
  'VITE_FEATURE_AI_REMEMBER',
  'VITE_FEATURE_CHANGE_QUEUE',
  'VITE_FEATURE_COLLAB_VISIBLE',
  'VITE_FEATURE_COVER_THEME',
  'VITE_FEATURE_DEST_FIRST',
  'VITE_FEATURE_INDOC_HANDOFF',
  'VITE_FEATURE_MAP_SHEET',
  'VITE_FEATURE_MOTION_V2',
  'VITE_FEATURE_OFFLINE_TRIP',
  'VITE_FEATURE_OPTIMISTIC_CREATE',
  'VITE_FEATURE_PLACE_BANK',
  'VITE_FEATURE_REORDER_MODE',
  'VITE_FEATURE_TODAY',
  'VITE_FEATURE_TRIP_DOCS',
  'VITE_KEYCLOAK_CLIENT_ID',
  'VITE_KEYCLOAK_REALM',
  'VITE_KEYCLOAK_URL',
  'VITE_MAP_VECTOR',
  'VITE_PASSKEY_SIGNAL',
  'VITE_REGISTRATION_ENABLED',
  'VITE_STEPUP_ACR',
  'VITE_TILE_PROVIDER',
  'VITE_TILE_URL',
  'VITE_SPANISH_UI',
  'VITE_FEATURE_INVITE_LINK',
  'VITE_FEATURE_DPOP',
  'VITE_WEB_VITALS_BEACON',
  'VITE_FEATURE_MAP_CANVAS',
] as const;

/** `define` entries (`import.meta.env.NAME` to `undefined`) for every switch the build was not given. */
export function unsetEnvDefines(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(OPTIONAL_ENV.filter((name) => env[name] === undefined).map((name) => [`import.meta.env.${name}`, 'undefined']));
}
