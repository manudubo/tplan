/**
 * Deployed commit (audit 2026-12-12, annex 14). The self-hosted image gets it as the APP_COMMIT build arg
 * (deploy/selfhost/backend/Dockerfile, set by deploy.sh from git) and the server writes it in its
 * "server listening" log line, next to the image label org.opencontainers.image.revision. The API never
 * serves it: unauthenticated probes learn nothing about the version (SEC-24, routes/health.ts).
 */
const COMMIT_RE = /^[0-9a-f]{7,40}$/;

/** The commit this process was built from, or "unknown" for anything that is not 7 to 40 hex characters. */
export function appCommit(env: Record<string, string | undefined>): string {
  const v = (env['APP_COMMIT'] ?? '').trim().toLowerCase();
  return COMMIT_RE.test(v) ? v : 'unknown';
}
