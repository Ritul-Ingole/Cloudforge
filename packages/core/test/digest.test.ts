import { describe, expect, it } from 'vitest';
import {
  hmacSha256Base64Url,
  hmacSha256Hex,
  randomToken,
  sha256Hex,
  timingSafeEqualHex,
} from '../src/digest.js';

const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const RFC4231_CASE2 = '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843';

describe('sha256Hex', () => {
  it('matches the known answer for "abc"', () => {
    expect(sha256Hex('abc')).toBe(ABC_SHA256);
  });

  it('matches the known answer for the empty string', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('hashes bytes and strings identically', () => {
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe(ABC_SHA256);
  });
});

describe('hmacSha256', () => {
  it('matches RFC 4231 test case 2', () => {
    expect(hmacSha256Hex('Jefe', 'what do ya want for nothing?')).toBe(RFC4231_CASE2);
  });

  it('encodes the same MAC as unpadded base64url', () => {
    const expected = Buffer.from(RFC4231_CASE2, 'hex').toString('base64url');
    expect(hmacSha256Base64Url('Jefe', 'what do ya want for nothing?')).toBe(expected);
    expect(expected).not.toContain('=');
  });

  it('changes when the key changes', () => {
    expect(hmacSha256Hex('other', 'what do ya want for nothing?')).not.toBe(RFC4231_CASE2);
  });
});

describe('timingSafeEqualHex', () => {
  it('returns true for equal hex, ignoring case', () => {
    expect(timingSafeEqualHex(ABC_SHA256, ABC_SHA256)).toBe(true);
    expect(timingSafeEqualHex('ABCDEF', 'abcdef')).toBe(true);
  });

  it('returns false for different values', () => {
    expect(timingSafeEqualHex(ABC_SHA256, RFC4231_CASE2)).toBe(false);
  });

  it('returns false on length mismatch without throwing', () => {
    expect(timingSafeEqualHex('abcd', 'abcdef')).toBe(false);
    expect(timingSafeEqualHex('', 'ab')).toBe(false);
  });

  it('returns false for non-hex or odd-length input without throwing', () => {
    expect(timingSafeEqualHex('zz', 'zz')).toBe(false);
    expect(timingSafeEqualHex('abc', 'abc')).toBe(false);
  });
});

describe('randomToken', () => {
  it('returns 43 base64url characters for the default 32 bytes', () => {
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('honours a custom byte length', () => {
    expect(randomToken(16)).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it('returns a different token on every call', () => {
    expect(randomToken()).not.toBe(randomToken());
  });
});
