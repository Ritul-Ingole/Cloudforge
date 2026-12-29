import { describe, expect, it } from 'vitest';
import { SsmNameError, ssmParameterName } from '../../src/index.js';

const ENV = '0193f6a2-0000-7000-8000-0000000000e1';

describe('SSM parameter names', () => {
  it.each([
    ['env:DB_PASSWORD', `/cloudforge/${ENV}/env/DB_PASSWORD`],
    ['org:SESSION_SECRET', `/cloudforge/${ENV}/org/SESSION_SECRET`],
    ['env:pg-db-password', `/cloudforge/${ENV}/env/pg-db-password`],
  ])('%s becomes the name with ":" replaced by "/"', (key, expected) => {
    expect(ssmParameterName(ENV, key)).toBe(expected);
  });

  it.each([['env:1starts-with-digit'], ['user:DB_PASSWORD'], ['env:'], ['env:has space']])(
    'refuses the secret key %s',
    (key) => {
      expect(() => ssmParameterName(ENV, key)).toThrow(SsmNameError);
    },
  );

  it('refuses an environment id that is not a UUID', () => {
    expect(() => ssmParameterName('not-an-id', 'env:DB_PASSWORD')).toThrow(/UUID/);
  });
});
