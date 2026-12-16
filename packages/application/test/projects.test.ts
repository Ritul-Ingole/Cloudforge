import { describe, expect, it } from 'vitest';
import { slugFromName } from '../src/services/projects.js';

describe('slugFromName', () => {
  it.each([
    ['Notes App', 'notes-app'],
    ['  Many   spaces ', 'many-spaces'],
    ['under_score', 'under-score'],
    ['UPPER', 'upper'],
    ['9 lives', 'lives'],
    ['--lead', 'lead'],
    ['trail--', 'trail'],
    ['a.b.c', 'a-b-c'],
    ['ünïcode name', 'n-code-name'],
    ['!!!', ''],
    ['123', ''],
    ['', ''],
  ])('turns %j into %j', (name, slug) => {
    expect(slugFromName(name)).toBe(slug);
  });

  it('cuts to 40 characters', () => {
    expect(slugFromName('a'.repeat(100))).toBe('a'.repeat(40));
  });
});
