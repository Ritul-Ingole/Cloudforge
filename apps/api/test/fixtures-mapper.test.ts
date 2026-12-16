import { describe, expect, it } from 'vitest';
import { toFixtureDto } from '../src/modules/fixtures/mappers.js';

describe('toFixtureDto', () => {
  it('returns exactly name and description', () => {
    const dto = toFixtureDto({ name: 'demo-notes', tooLarge: false } as { name: string });
    expect(Object.keys(dto).sort()).toEqual(['description', 'name']);
    expect(dto.description).not.toBe('');
  });

  it('gives an unknown directory an empty description', () => {
    expect(toFixtureDto({ name: 'something-new' })).toEqual({ name: 'something-new', description: '' });
    expect(toFixtureDto({ name: 'constructor' })).toEqual({ name: 'constructor', description: '' });
    expect(toFixtureDto({ name: '__proto__' })).toEqual({ name: '__proto__', description: '' });
  });
});
