/**
 * Build-time switch of the WebAuthn Signal API in the app (modules/passkeySignal.ts,
 * docs/design/roadmap/02-passkeys-signal-api.md).
 *
 * Opt-in: VITE_PASSKEY_SIGNAL=true|1|on|yes turns it on; unset or anything else means off, and then the module is never
 * loaded. Pure and dependency-free, like the other *Flag.ts modules.
 */
export function isPasskeySignalEnabled(flag: string | undefined = import.meta.env.VITE_PASSKEY_SIGNAL as string | undefined): boolean {
  const f = (flag ?? '').trim().toLowerCase();
  return f === 'true' || f === '1' || f === 'on' || f === 'yes';
}
