import type { Context } from 'hono';
import { clientIp, ipKey } from '../middleware/client-ip';
import { hashOtp } from './otp-core';

/**
 * Who is guessing a recovery code, for the AU-02 failure cap (db/queries/otp.ts): the client network as the rate
 * limiter sees it (client-ip.ts: TRUSTED_PROXY_HOPS decides how far forwarding headers are trusted; IPv6 by /64),
 * as an HMAC keyed with OTP_SECRET. The stored subject never holds the address, and without the secret it cannot be
 * matched back to one. A request whose address cannot be told shares one bucket, as in the rate limiter.
 */
export async function otpRequesterKey(c: Context, secret: string): Promise<string> {
  const ip = clientIp(c);
  return hashOtp(`otp-requester:${ip ? ipKey(ip) : 'unknown'}`, secret);
}
