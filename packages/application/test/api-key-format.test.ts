import { describe, expect, it } from 'vitest';
import { parseApiKey } from '../src/index.js';

const KEY_ID = 'AB12CD34EF56';
const SECRET = 'A'.repeat(43);

describe('parseApiKey', () => {
  it('splits a valid key into key ID and secret', () => {
    expect(parseApiKey(`cfk_${KEY_ID}_${SECRET}`)).toEqual({ keyId: KEY_ID, secret: SECRET });
  });

  it('accepts secrets that contain - and _', () => {
    const secret = `${'a_-'.repeat(14)}a`;
    expect(secret).toHaveLength(43);
    expect(parseApiKey(`cfk_${KEY_ID}_${secret}`)).toEqual({ keyId: KEY_ID, secret });
  });

  const invalid: [string, string][] = [
    ['empty', ''],
    ['wrong prefix', `cfx_${KEY_ID}_${SECRET}`],
    ['no prefix', `${KEY_ID}_${SECRET}`],
    ['lowercase key ID', `cfk_${KEY_ID.toLowerCase()}_${SECRET}`],
    ['key ID with I, L, O or U', `cfk_ABCDEFGHIJKL_${SECRET}`],
    ['key ID too short', `cfk_AB12CD34EF5_${SECRET}`],
    ['key ID too long', `cfk_AB12CD34EF567_${SECRET}`],
    ['secret too short', `cfk_${KEY_ID}_${'A'.repeat(42)}`],
    ['secret too long', `cfk_${KEY_ID}_${'A'.repeat(44)}`],
    ['secret with a character outside base64url', `cfk_${KEY_ID}_${'A'.repeat(42)}+`],
    ['trailing newline', `cfk_${KEY_ID}_${SECRET}\n`],
    ['leading space', ` cfk_${KEY_ID}_${SECRET}`],
    ['extra segment', `cfk_${KEY_ID}_${SECRET}_x`],
  ];
  it.each(invalid)('returns null for %s', (_name, raw) => {
    expect(parseApiKey(raw)).toBeNull();
  });
});
