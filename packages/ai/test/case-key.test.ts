import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { computeCaseKey } from '../src/index.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('computeCaseKey', () => {
  it('is sha256 of the feature, a newline and the normalized content', () => {
    expect(computeCaseKey('architect', 'Web and API')).toBe(sha('architect\nweb and api'));
    expect(computeCaseKey('diagnostics', 'x')).toBe(sha('diagnostics\nx'));
  });

  it('trims, collapses whitespace runs of every kind and lower-cases', () => {
    const base = computeCaseKey('architect', 'a cheap web and api');
    expect(computeCaseKey('architect', '  A  CHEAP\tweb\n\nand   API \n')).toBe(base);
  });

  it('keeps different content, and different features, apart', () => {
    expect(computeCaseKey('architect', 'web')).not.toBe(computeCaseKey('architect', 'api'));
    expect(computeCaseKey('architect', 'web')).not.toBe(computeCaseKey('diagnostics', 'web'));
  });

  it('gives 64 lower-case hex characters', () => {
    expect(computeCaseKey('architect', '')).toMatch(/^[0-9a-f]{64}$/);
  });
});
