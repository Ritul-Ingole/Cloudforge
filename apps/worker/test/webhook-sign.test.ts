import { describe, expect, it } from 'vitest';
import { nextDeliveryDelay, pinnedLookup } from '../src/dispatcher/deliver.js';
import { signWebhook, verifyWebhookSignature } from '../src/dispatcher/sign.js';

describe('T-EVT-03: signWebhook', () => {
  // Computed with Python hmac and with Node crypto (two implementations): HMAC-SHA256 with the key "whsec_test-secret-0123456789" over
  // "1767225600.{"a":1}". CF-076's SDK verifier must give the same value. The key includes the whsec_ prefix.
  const SECRET = 'whsec_test-secret-0123456789';
  const BODY = '{"a":1}';
  const T = 1_767_225_600;
  const VECTOR = 't=1767225600,v1=fbd10d6d00b82e6f48bb7ecd1384579ac8f0d40868751a1f6ee89618d703f2bf';

  it('T-EVT-03: has the form t=<seconds>,v1=<64 hex>', () => {
    expect(signWebhook(SECRET, BODY, T)).toMatch(/^t=1767225600,v1=[0-9a-f]{64}$/);
  });

  it('T-EVT-03: matches the known vector (the key is the full secret, prefix included)', () => {
    expect(signWebhook(SECRET, BODY, T)).toBe(VECTOR);
    expect(signWebhook(SECRET.slice('whsec_'.length), BODY, T)).not.toBe(VECTOR);
  });

  it('T-EVT-03: verifies with the documented receiver rules', () => {
    const header = signWebhook(SECRET, BODY, T);
    expect(verifyWebhookSignature(SECRET, header, BODY, T)).toBe(true);
    expect(verifyWebhookSignature(SECRET, header, BODY, T + 300)).toBe(true);
    expect(verifyWebhookSignature(SECRET, header, BODY, T + 301)).toBe(false); // replayed
    expect(verifyWebhookSignature(SECRET, header, BODY, T - 301)).toBe(false);
    expect(verifyWebhookSignature(SECRET, header, `${BODY} `, T)).toBe(false); // body changed
    expect(verifyWebhookSignature('whsec_other', header, BODY, T)).toBe(false);
    expect(verifyWebhookSignature(SECRET, header.replace('t=1767225600', 't=1767225601'), BODY, T)).toBe(
      false,
    );
    expect(verifyWebhookSignature(SECRET, 'garbage', BODY, T)).toBe(false);
  });
});

describe('T-EVT-03: nextDeliveryDelay', () => {
  const schedule = [30_000, 120_000, 600_000, 1_800_000, 3_600_000, 10_800_000, 21_600_000];

  it('T-EVT-03: gives the schedule of EVENTS section 6 for failures 1 to 7', () => {
    schedule.forEach((base, i) => {
      expect(nextDeliveryDelay(i + 1, () => 0.5)).toBe(base);
    });
  });

  it('T-EVT-03: jitters by plus or minus 20 percent', () => {
    expect(nextDeliveryDelay(1, () => 0)).toBe(24_000);
    expect(nextDeliveryDelay(1, () => 1)).toBe(36_000);
    expect(nextDeliveryDelay(7, () => 0)).toBe(17_280_000);
    expect(nextDeliveryDelay(7, () => 1)).toBe(25_920_000);
  });

  it('T-EVT-03: abandons after the 8th failed attempt, and for a count that makes no sense', () => {
    expect(nextDeliveryDelay(8, () => 0.5)).toBeNull();
    expect(nextDeliveryDelay(9, () => 0.5)).toBeNull();
    expect(nextDeliveryDelay(0, () => 0.5)).toBeNull();
    expect(nextDeliveryDelay(-1, () => 0.5)).toBeNull();
    expect(nextDeliveryDelay(1.5, () => 0.5)).toBeNull();
  });
});

describe('T-SEC-11: pinnedLookup', () => {
  it('T-SEC-11: answers with the checked address for a single-address lookup', () => {
    let seen: unknown[] = [];
    pinnedLookup('203.0.113.9', 4)('anything.example.com', {}, (...args: unknown[]) => {
      seen = args;
    });
    expect(seen).toEqual([null, '203.0.113.9', 4]);
  });

  it('T-SEC-11: answers with a list when Node asks for all addresses (autoSelectFamily), never another address', () => {
    let seen: unknown[] = [];
    pinnedLookup('2606:4700::1', 6)('anything.example.com', { all: true }, (...args: unknown[]) => {
      seen = args;
    });
    expect(seen).toEqual([null, [{ address: '2606:4700::1', family: 6 }]]);
  });
});
