import { createHmac, timingSafeEqual } from 'node:crypto';

const HEADER = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/;

/**
 * Checks a `CloudForge-Signature` header: `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 * Returns false for a bad signature, a malformed header or a timestamp more than `toleranceSeconds` (default 300)
 * from now. It never throws. Pass the raw bytes as received, not re-serialized JSON.
 *
 * @see docs/specs/EVENTS.md#6-webhook-delivery
 */
export function verifyWebhookSignature(opts: {
  secret: string;
  header: string;
  rawBody: string | Uint8Array;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): boolean {
  try {
    const match = HEADER.exec(opts.header);
    if (match?.[1] === undefined || match[2] === undefined) return false;
    const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - Number(match[1])) > (opts.toleranceSeconds ?? 300)) return false;
    const expected = createHmac('sha256', opts.secret).update(`${match[1]}.`).update(opts.rawBody).digest();
    return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
  } catch {
    return false;
  }
}
