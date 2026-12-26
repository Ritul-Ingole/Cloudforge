import { describe, expect, it } from 'vitest';
import { createSecretScanner } from '../src/secret-scanner.js';
import type { ScanChannel } from '../src/secret-scanner.js';

const VALUE = 'cf-test-secret "9f2c"/+&=?';
const CHANNELS: ScanChannel[] = [
  'log',
  'event',
  'outbox',
  'audit',
  'api-response',
  'operation-log',
  'ai-request',
  'ai-record',
  'webhook-body',
  'database',
];

const scannerWith = (value = VALUE) => {
  const scanner = createSecretScanner();
  scanner.plant('org secret', value);
  return scanner;
};

describe('T-SEC-12 secret scanner', () => {
  it.each(CHANNELS)('T-SEC-12: finds a leak in the %s channel', (channel) => {
    const scanner = scannerWith();
    scanner.add(channel, 'seeded', `before ${VALUE} after`);
    expect(scanner.findings()).toEqual([{ name: 'org secret', channel, source: 'seeded', form: 'raw' }]);
    expect(() => {
      scanner.assertClean();
    }).toThrow(`org secret (${VALUE}) in ${channel} [seeded] as raw`);
  });

  it.each([
    ['JSON-escaped', JSON.stringify({ a: VALUE })],
    ['URL-encoded', `https://x.test/?q=${encodeURIComponent(VALUE)}`],
    ['base64', Buffer.from(VALUE).toString('base64')],
    ['base64 one byte in', Buffer.from(`a${VALUE}z`).toString('base64')],
    ['base64 two bytes in', Buffer.from(`ab${VALUE}z`).toString('base64')],
    ['base64url', Buffer.from(VALUE).toString('base64url')],
    ['nested in an object', { deep: [{ value: VALUE }] }],
  ])('T-SEC-12: finds the %s form', (_name, text) => {
    const scanner = scannerWith();
    scanner.add('event', 'seeded', text);
    expect(scanner.findings()).toHaveLength(1);
  });

  it('T-SEC-12: finds a leak written through the log destination', () => {
    const scanner = scannerWith();
    scanner.logDestination.write(JSON.stringify({ msg: VALUE }));
    expect(scanner.findings()[0]?.channel).toBe('log');
  });

  it('T-SEC-12: reports nothing for clean text and refuses a value too short to search for', () => {
    const scanner = scannerWith();
    scanner.add('log', 'seeded', 'cf-test-secret is only the prefix');
    expect(() => {
      scanner.assertClean();
    }).not.toThrow();
    expect(() => {
      scanner.plant('short', 'abc');
    }).toThrow('too short');
  });
});
