import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The webhook signature (EVENTS.md section 6): `t=<unix seconds>,v1=<hex(HMAC-SHA256(secret, "<t>.<raw body>"))>`.
 * The HMAC key is the whole secret string as it was shown to the owner, including the `whsec_` prefix. A receiver must
 * use the same string, compare in constant time and reject a timestamp more than 300 seconds away from its own clock.
 *
 * @see docs/specs/EVENTS.md#6-webhook-delivery
 */
export function signWebhook(secret: string, rawBody: string, nowSeconds: number): string {
  const t = String(Math.floor(nowSeconds));
  const mac = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${mac}`;
}

/** The receiver side, for tests and as the reference for the SDK verifier (CF-076). */
export function verifyWebhookSignature(
  secret: string,
  header: string,
  rawBody: string,
  nowSeconds: number,
  toleranceSeconds = 300,
): boolean {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header);
  if (match?.[1] === undefined || match[2] === undefined) return false;
  if (Math.abs(nowSeconds - Number(match[1])) > toleranceSeconds) return false;
  const expected = createHmac('sha256', secret).update(`${match[1]}.${rawBody}`).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}
