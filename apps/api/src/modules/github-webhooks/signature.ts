import { createHmac, timingSafeEqual } from 'node:crypto';

const SIGNATURE = /^sha256=([0-9a-f]{64})$/;

/**
 * Checks `X-Hub-Signature-256` (`sha256=<hex>`) against HMAC-SHA256 of the exact raw bytes.
 * The body is never parsed or re-serialized first. Any malformed header is simply false.
 *
 * @see docs/specs/REPO_INTELLIGENCE.md#2-github-app
 */
export function verifyGithubSignature(secret: string, rawBody: Buffer, header: string | undefined): boolean {
  const match = header === undefined ? null : SIGNATURE.exec(header);
  if (match?.[1] === undefined) return false;
  const presented = Buffer.from(match[1], 'hex');
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}
