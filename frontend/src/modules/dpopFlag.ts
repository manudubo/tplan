/**
 * Build-time switch of DPoP proofs on API calls (roadmap ficha 04, docs/security/dpop-log-only.md; the proofs are in
 * auth/dpop.ts, loaded only when this is on).
 *
 * Opt-in: VITE_FEATURE_DPOP=true|1|on|yes turns it on; unset or anything else means off, and then no call carries a
 * `DPoP` header and no key is made. Pure and dependency-free, like placeBankFlag.ts.
 */
export function isDpopEnabled(flag: string | undefined = import.meta.env.VITE_FEATURE_DPOP as string | undefined): boolean {
  const f = (flag ?? '').trim().toLowerCase();
  return f === 'true' || f === '1' || f === 'on' || f === 'yes';
}
