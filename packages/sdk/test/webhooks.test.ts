import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from '../src/webhooks.js';

// Built at run time so no secret-looking literal sits in the source.
const SECRET = ['whsec', 'unit', 'test', 'x'.repeat(12)].join('_');
const NOW = 1_800_000_000;
const BODY = '{"id":"e1","type":"environment.ready","data":{"a":[1,2]}}';

const sign = (secret: string, t: number, body: string): string =>
  `t=${String(t)},v1=${createHmac('sha256', secret)
    .update(`${String(t)}.${body}`)
    .digest('hex')}`;
const check = (header: string, over: Partial<Parameters<typeof verifyWebhookSignature>[0]> = {}): boolean =>
  verifyWebhookSignature({ secret: SECRET, header, rawBody: BODY, nowSeconds: NOW, ...over });

describe('T-EVT-04 verifyWebhookSignature', () => {
  it('accepts a valid signature over a string or bytes', () => {
    const header = sign(SECRET, NOW, BODY);
    expect(check(header)).toBe(true);
    expect(check(header, { rawBody: new TextEncoder().encode(BODY) })).toBe(true);
  });

  it('rejects a tampered body and a wrong secret', () => {
    const header = sign(SECRET, NOW, BODY);
    expect(check(header, { rawBody: `${BODY} ` })).toBe(false);
    expect(check(header, { secret: `${SECRET}x` })).toBe(false);
  });

  it('rejects a timestamp more than 300 s away and accepts 300 s', () => {
    expect(check(sign(SECRET, NOW - 301, BODY))).toBe(false);
    expect(check(sign(SECRET, NOW + 301, BODY))).toBe(false);
    expect(check(sign(SECRET, NOW - 300, BODY))).toBe(true);
  });

  it('honors toleranceSeconds', () => {
    expect(check(sign(SECRET, NOW - 50, BODY), { toleranceSeconds: 10 })).toBe(false);
  });

  it('returns false for malformed headers and never throws', () => {
    const good = sign(SECRET, NOW, BODY);
    const bad = [
      '',
      'garbage',
      'v1=abc',
      `t=${String(NOW)}`,
      `t=${String(NOW)},v1=zz`,
      `t=abc,v1=${'0'.repeat(64)}`,
      `t=${String(NOW)},v1=${'0'.repeat(63)}`,
      `${good},extra=1`,
      good.toUpperCase(),
    ];
    for (const header of bad) expect(check(header)).toBe(false);
    expect(check(good, { secret: undefined as unknown as string })).toBe(false);
  });
});
