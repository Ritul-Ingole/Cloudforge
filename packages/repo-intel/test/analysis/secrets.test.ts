import { describe, expect, it } from 'vitest';
import { isSecretLike } from '../../src/analysis/secrets.js';

describe('isSecretLike', () => {
  it.each([
    ['API_KEY', 'x'],
    ['db_password', 'hunter2'],
    ['GITHUB_TOKEN', 'abc'],
    ['MY_SECRET', '1'],
    ['PASSWD', 'x'],
    ['PRIVATE_KEY', 'x'],
    ['AWS_ACCESS_KEY', 'x'],
  ])('is true for secret-looking name %s with a non-empty value', (name, value) => {
    expect(isSecretLike(name, value)).toBe(true);
  });

  it('is false for a secret-looking name with an empty value', () => {
    expect(isSecretLike('API_KEY', '')).toBe(false);
  });

  it.each([
    ['AKIAABCDEFGHIJKLMNOP'],
    [`ghp_${'a'.repeat(36)}`],
    [`gho_${'A1'.repeat(20)}`],
    ['-----BEGIN RSA PRIVATE KEY-----\nabc'],
    ['-----BEGIN PRIVATE KEY-----'],
  ])('is true for the credential shape %#', (value) => {
    expect(isSecretLike('SOMETHING', value)).toBe(true);
  });

  it('is true for 32+ characters with at least three character classes', () => {
    expect(isSecretLike('X', `${'a'.repeat(16)}${'B'.repeat(15)}1`)).toBe(true); // lower, upper, digit
    expect(isSecretLike('X', `${'a'.repeat(30)}-1`)).toBe(true); // lower, other, digit
  });

  it('is false for 32+ characters with only two character classes', () => {
    expect(isSecretLike('X', `${'a'.repeat(31)}1`)).toBe(false);
    expect(isSecretLike('X', 'a'.repeat(40))).toBe(false);
  });

  it('is false for a short value with many character classes', () => {
    expect(isSecretLike('X', 'aB1-')).toBe(false);
    expect(isSecretLike('X', `${'aB1-'.repeat(7)}a`)).toBe(false); // 29 characters
  });

  it.each([
    ['info'],
    ['production'],
    ['8080'],
    ['postgres://app:app@db:5432/app'],
    ['AKIA123'],
    ['ghp_short'],
  ])('is false for the ordinary value %s', (value) => {
    expect(isSecretLike('LOG_LEVEL', value)).toBe(false);
  });
});
