import { describe, expect, it } from 'vitest';
import { sanitizeLine, sanitizeText } from '../src/sanitize.js';

const AWS_KEY = 'AKIA' + 'ABCDEFGHIJKLMNOP';
const AWS_TEMP_KEY = 'ASIA' + 'ABCDEFGHIJKLMNOP';

describe('sanitizeLine', () => {
  it('redacts AWS access key ids', () => {
    expect(sanitizeLine(`key ${AWS_KEY} and ${AWS_TEMP_KEY}`)).toBe('key [REDACTED] and [REDACTED]');
  });

  it('redacts credentials in Postgres URLs and keeps the rest', () => {
    expect(sanitizeLine('connecting to postgresql://u:p@h/db now')).toBe(
      'connecting to postgresql://[REDACTED]@h/db now',
    );
    expect(sanitizeLine('postgres://admin:hunter2@db:5432/app')).toBe('postgres://[REDACTED]@db:5432/app');
  });

  it('redacts bearer tokens', () => {
    expect(sanitizeLine('Authorization: Bearer abc.def-123')).toBe('Authorization: Bearer [REDACTED]');
  });

  it('redacts secret, password and token assignments case-insensitively', () => {
    expect(sanitizeLine('PASSWORD=hunter2 db_token=abc other=fine secret=x')).toBe(
      'PASSWORD=[REDACTED] db_token=[REDACTED] other=fine secret=[REDACTED]',
    );
  });

  it('replaces exact known secrets everywhere, longest first', () => {
    const line = 'value=s3cr3t-long and s3cr3t again';
    expect(sanitizeLine(line, ['s3cr3t', 's3cr3t-long'])).toBe('value=[REDACTED] and [REDACTED] again');
  });

  it('ignores empty known secrets instead of corrupting the line', () => {
    expect(sanitizeLine('plain text', [''])).toBe('plain text');
  });

  it('leaves clean lines untouched', () => {
    expect(sanitizeLine('Apply complete! Resources: 3 added.')).toBe('Apply complete! Resources: 3 added.');
  });
});

describe('sanitizeText', () => {
  it('applies the same redactions as sanitizeLine', () => {
    expect(sanitizeText(`Bearer x and ${AWS_KEY}`, { knownSecrets: ['and'] })).toBe(
      'Bearer [REDACTED] [REDACTED] [REDACTED]',
    );
  });

  it('does not truncate when maxLength is absent or large enough', () => {
    expect(sanitizeText('a'.repeat(50))).toBe('a'.repeat(50));
    expect(sanitizeText('abc', { maxLength: 3 })).toBe('abc');
  });

  it('truncates to maxLength including the marker', () => {
    const out = sanitizeText('a'.repeat(100), { maxLength: 30 });
    expect(out).toHaveLength(30);
    expect(out.endsWith('…[truncated]')).toBe(true);
  });

  it('redacts before truncating so no secret fragment survives', () => {
    const out = sanitizeText(`${'x'.repeat(10)}hunter2hunter2`, {
      knownSecrets: ['hunter2hunter2'],
      maxLength: 100,
    });
    expect(out).toBe('xxxxxxxxxx[REDACTED]');
  });
});
