import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyGithubSignature } from '../src/modules/github-webhooks/signature.js';

const secret = 'fake-webhook-secret-0123456789';
const sign = (body: string | Buffer, key = secret): string =>
  `sha256=${createHmac('sha256', key).update(body).digest('hex')}`;

describe('verifyGithubSignature', () => {
  const body = Buffer.from('{"a":1}');

  it('accepts the HMAC-SHA256 of the exact bytes', () => {
    expect(verifyGithubSignature(secret, body, sign(body))).toBe(true);
  });

  it('is computed over raw bytes: pretty and compact JSON of the same data need their own signature', () => {
    const compact = Buffer.from(JSON.stringify({ a: 1, b: [1, 2] }));
    const pretty = Buffer.from(JSON.stringify({ a: 1, b: [1, 2] }, null, 4));
    const padded = Buffer.from(`\n  ${compact.toString()}  \r\n`);
    for (const raw of [compact, pretty, padded]) {
      expect(verifyGithubSignature(secret, raw, sign(raw))).toBe(true);
    }
    expect(verifyGithubSignature(secret, pretty, sign(compact))).toBe(false);
    expect(verifyGithubSignature(secret, padded, sign(compact))).toBe(false);
  });

  it('signs non-ASCII bytes exactly as sent', () => {
    const literal = Buffer.from('{"name":"Zoë ✓"}', 'utf8');
    const escaped = Buffer.from('{"name":"Zo\\u00eb \\u2713"}', 'utf8'); // same data, different bytes
    expect(JSON.parse(literal.toString('utf8'))).toEqual(JSON.parse(escaped.toString('utf8')));
    expect(verifyGithubSignature(secret, literal, sign(literal))).toBe(true);
    expect(verifyGithubSignature(secret, escaped, sign(literal))).toBe(false);
    expect(verifyGithubSignature(secret, escaped, sign(escaped))).toBe(true);
  });

  it('accepts an empty body with its own signature', () => {
    expect(verifyGithubSignature(secret, Buffer.alloc(0), sign(''))).toBe(true);
  });

  it.each([
    ['a missing header', undefined],
    ['an empty header', ''],
    ['no prefix', sign(body).slice(7)],
    ['the sha1 scheme', `sha1=${'a'.repeat(40)}`],
    ['upper-case hex', sign(body).toUpperCase().replace('SHA256=', 'sha256=')],
    ['a short digest', `sha256=${'a'.repeat(63)}`],
    ['a long digest', `sha256=${'a'.repeat(65)}`],
    ['non-hex characters', `sha256=${'z'.repeat(64)}`],
    ['trailing whitespace', `${sign(body)} `],
    ['leading whitespace', ` ${sign(body)}`],
    ['a doubled header value', `${sign(body)},${sign(body)}`],
    ['the right digest with a wrong prefix case', sign(body).replace('sha256', 'SHA256')],
  ])('rejects %s', (_name, header) => {
    expect(verifyGithubSignature(secret, body, header)).toBe(false);
  });

  it('rejects a signature made with another secret', () => {
    expect(verifyGithubSignature(secret, body, sign(body, 'another-secret-another-secret'))).toBe(false);
  });

  it('rejects a changed body', () => {
    expect(verifyGithubSignature(secret, Buffer.from('{"a":2}'), sign(body))).toBe(false);
  });
});
