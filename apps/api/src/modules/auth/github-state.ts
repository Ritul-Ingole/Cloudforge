import { timingSafeEqual } from 'node:crypto';
import { hmacSha256Base64Url } from '@cloudforge/core';
import { z } from 'zod';

const MAX_RETURN_TO_LENGTH = 512;

/** Constant-time string comparison. The length check comes first because `timingSafeEqual` throws on unequal lengths. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function hasUnsafeCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    // Backslash, C0 control characters (tab, CR, LF, ...) and DEL: browsers strip or rewrite them in URLs.
    if (code === 0x5c || code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Returns `raw` only when it is a same-origin relative path: it starts with a single `/`, has no
 * backslash or control character, and is at most 512 characters. Anything else becomes `/`.
 *
 * @see docs/specs/API.md#5-session-and-identity
 */
export function safeReturnTo(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  if (raw.length === 0 || raw.length > MAX_RETURN_TO_LENGTH) return '/';
  if (!raw.startsWith('/') || raw.startsWith('//')) return '/';
  if (hasUnsafeCharacter(raw)) return '/';
  return raw;
}

const StatePayloadSchema = z.strictObject({
  nonce: z.string().min(1),
  returnTo: z.string(),
  exp: z.number().int(),
});

/**
 * Signs the OAuth state: `base64url(JSON) + "." + HMAC-SHA256(secret, base64url(JSON))`.
 * `exp` is epoch seconds.
 *
 * @see docs/specs/AUTH_AND_TENANCY.md#4-github-sign-in
 */
export function signState(secret: Buffer, payload: { nonce: string; returnTo: string; exp: number }): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${hmacSha256Base64Url(secret, body)}`;
}

/**
 * Verifies signature (constant time), shape and expiry. `now` is epoch seconds. Returns null for any
 * problem. The returned `returnTo` is sanitized again with {@link safeReturnTo}.
 */
export function verifyState(
  secret: Buffer,
  state: string,
  now: number,
): { nonce: string; returnTo: string } | null {
  const parts = state.split('.');
  const [body, signature] = parts;
  if (parts.length !== 2 || body === undefined || signature === undefined) return null;
  if (!constantTimeEqual(hmacSha256Base64Url(secret, body), signature)) return null;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  const parsed = StatePayloadSchema.safeParse(json);
  if (!parsed.success || parsed.data.exp <= now) return null;
  return { nonce: parsed.data.nonce, returnTo: safeReturnTo(parsed.data.returnTo) };
}
