import { hmacSha256Base64Url } from '@cloudforge/core';
import { describe, expect, it } from 'vitest';
import { constantTimeEqual, safeReturnTo, signState, verifyState } from '../src/modules/auth/github-state.js';

const SECRET = Buffer.from('unit-test-session-secret-32-bytes!!');
const NOW = 1_800_000_000;

describe('safeReturnTo', () => {
  const unsafe: [string, unknown][] = [
    ['empty string', ''],
    ['tab after the slash', '/\t/evil.test'],
    ['backslash after the slash', '/\\evil.test'],
    ['protocol-relative', '//evil.test'],
    ['absolute URL', 'https://evil.test'],
    ['no leading slash', 'o/acme'],
    ['carriage return', '/ok\r\nSet-Cookie: x=1'],
    ['newline', '/ok\nnext'],
    ['NUL', '/ok\u0000'],
    ['DEL', '/ok\u007f'],
    ['513 characters', `/${'a'.repeat(512)}`],
    ['undefined', undefined],
    ['array', ['/o/acme']],
    ['number', 5],
  ];
  it.each(unsafe)('falls back to / for %s', (_name, raw) => {
    expect(safeReturnTo(raw)).toBe('/');
  });

  const safe = ['/', '/o/acme', '/o/acme/settings?tab=members', `/${'a'.repeat(511)}`];
  it.each(safe)('keeps %s', (raw) => {
    expect(safeReturnTo(raw)).toBe(raw);
  });
});

describe('signState and verifyState', () => {
  const payload = { nonce: 'nonce-1', returnTo: '/o/acme', exp: NOW + 600 };

  it('round-trips a valid state', () => {
    expect(verifyState(SECRET, signState(SECRET, payload), NOW)).toEqual({
      nonce: 'nonce-1',
      returnTo: '/o/acme',
    });
  });

  it('rejects a changed payload', () => {
    const [body, signature] = signState(SECRET, payload).split('.');
    const forged = Buffer.from(JSON.stringify({ ...payload, returnTo: '/admin' })).toString('base64url');
    expect(body).not.toBe(forged);
    expect(verifyState(SECRET, `${forged}.${signature ?? ''}`, NOW)).toBeNull();
  });

  it('rejects a changed signature, a wrong secret and a missing signature', () => {
    const state = signState(SECRET, payload);
    expect(verifyState(SECRET, `${state.slice(0, -1)}${state.endsWith('A') ? 'B' : 'A'}`, NOW)).toBeNull();
    expect(verifyState(Buffer.from('another-secret-another-secret-0000'), state, NOW)).toBeNull();
    expect(verifyState(SECRET, state.split('.')[0] ?? '', NOW)).toBeNull();
    expect(verifyState(SECRET, `${state}.extra`, NOW)).toBeNull();
    expect(verifyState(SECRET, '', NOW)).toBeNull();
  });

  it('rejects an expired state, including at the exact expiry second', () => {
    const state = signState(SECRET, payload);
    expect(verifyState(SECRET, state, NOW + 599)).not.toBeNull();
    expect(verifyState(SECRET, state, NOW + 600)).toBeNull();
    expect(verifyState(SECRET, state, NOW + 601)).toBeNull();
  });

  it('rejects a correctly signed payload that is not valid JSON or has the wrong shape', () => {
    const sign = (body: string) => `${body}.${hmacSha256Base64Url(SECRET, body)}`;
    expect(verifyState(SECRET, sign(Buffer.from('not json').toString('base64url')), NOW)).toBeNull();
    const extra = Buffer.from(JSON.stringify({ ...payload, admin: true })).toString('base64url');
    expect(verifyState(SECRET, sign(extra), NOW)).toBeNull();
    const noNonce = Buffer.from(JSON.stringify({ returnTo: '/', exp: NOW + 5 })).toString('base64url');
    expect(verifyState(SECRET, sign(noNonce), NOW)).toBeNull();
  });

  it('sanitizes an unsafe returnTo inside a correctly signed state', () => {
    const state = signState(SECRET, { ...payload, returnTo: '//evil.test' });
    expect(verifyState(SECRET, state, NOW)?.returnTo).toBe('/');
  });
});

describe('constantTimeEqual', () => {
  it('compares equal, different and different-length strings without throwing', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(true);
  });
});
