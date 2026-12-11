import { describe, expect, it } from 'vitest';
import { normalizeRelativePath, pointer } from '../src/paths.js';

describe('normalizeRelativePath', () => {
  it.each([
    ['web', 'web'],
    ['db/seed.sql', 'db/seed.sql'],
    ['./web', 'web'],
    ['web/', 'web'],
    ['web//api', 'web/api'],
    ['./a/./b//c/', 'a/b/c'],
    ['.', '.'],
    ['./', '.'],
    ['././.', '.'],
    ['.hidden/file', '.hidden/file'],
    ['a'.repeat(255), 'a'.repeat(255)],
  ])('accepts %j and returns %j', (input, expected) => {
    expect(normalizeRelativePath(input)).toEqual({ ok: true, path: expected });
  });

  it.each([
    ['empty', ''],
    ['absolute', '/etc/passwd'],
    ['parent segment', '../x'],
    ['nested parent segment', 'a/../b'],
    ['trailing parent segment', 'a/..'],
    ['backslash', 'a\\b'],
    ['NUL byte', 'a\0b'],
    ['256 characters', 'a'.repeat(256)],
  ])('rejects %s', (_label, input) => {
    expect(normalizeRelativePath(input)).toEqual({ ok: false });
  });

  it('allows names that merely contain dots', () => {
    expect(normalizeRelativePath('a..b/c...')).toEqual({ ok: true, path: 'a..b/c...' });
  });
});

describe('pointer', () => {
  it('joins segments and returns the empty string for the root', () => {
    expect(pointer([])).toBe('');
    expect(pointer(['spec', 'components', 0, 'port'])).toBe('/spec/components/0/port');
  });

  it('escapes ~ and / as RFC 6901 requires', () => {
    expect(pointer(['a/b', 'c~d'])).toBe('/a~1b/c~0d');
  });
});
