/**
 * The email verification gate: any API call answering 403 email_not_verified (src/api/client.ts dispatches
 * EMAIL_NOT_VERIFIED_EVENT) shows the verification screen; once verified, `onVerified` runs (default: reload, so the
 * page fetches its data again with the new token).
 *
 * The gate is installed on every signed-in page, but the screen (src/auth/verifyEmail.ts, with its code field,
 * resend cooldown and the auth flow calls) only matters to an account whose address is not verified yet. So the gate is
 * this listener alone, and the screen is fetched when the event arrives (second audit round, 2026-12-31: about 2 KB
 * gzip off the up-front JS of every page).
 */
import { EMAIL_NOT_VERIFIED_EVENT } from './emailEvent';
import type { VerifyEmailOptions } from './verifyEmail';

/** True from the first event until the screen resolves: a second event while the screen loads or shows is the same one. */
let busy = false;

export function installEmailVerificationGate(
  context: () => VerifyEmailOptions | null,
  onVerified: () => void = () => window.location.reload(),
): () => void {
  const handler = (): void => {
    if (busy) return;
    const ctx = context();
    if (!ctx) return;
    busy = true;
    void import('./verifyEmail')
      .then(async (screen) => {
        // Already on screen (the page showed it itself, as the dashboard does for GET /users/me): leave it to that caller.
        if (screen.isEmailVerificationShown()) return;
        await screen.showEmailVerification(ctx);
        onVerified();
      })
      .catch(() => { /* the chunk did not load (offline, a new deploy): the next 403 tries again */ })
      .finally(() => { busy = false; });
  };
  window.addEventListener(EMAIL_NOT_VERIFIED_EVENT, handler);
  return () => window.removeEventListener(EMAIL_NOT_VERIFIED_EVENT, handler);
}

/** Test-only. */
export function __resetVerifyEmailGateForTests(): void {
  busy = false;
}
