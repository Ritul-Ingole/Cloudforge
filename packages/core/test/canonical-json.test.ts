import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/canonical-json.js';
import { isAppError } from '../src/errors.js';

class Point {
  readonly x = 1;
}
const classInstance: unknown = new Point();

/** JSON has no negative zero (`JSON.stringify(-0)` is "0"), so it is not a JSON-safe value. */
function withoutNegativeZero(value: unknown): unknown {
  if (Object.is(value, -0)) return 0;
  if (Array.isArray(value)) return value.map((item: unknown) => withoutNegativeZero(item));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutNegativeZero(v)]));
  }
  return value;
}

describe('canonicalJson', () => {
  it('sorts object keys at every depth and drops whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, 2], c: 'x' } })).toBe('{"a":{"c":"x","d":[3,2]},"b":1}');
  });

  it('keeps array order and serializes scalars like JSON.stringify', () => {
    expect(canonicalJson([3, 'a', null, true, [2, 1]])).toBe('[3,"a",null,true,[2,1]]');
    expect(canonicalJson('he"llo')).toBe('"he\\"llo"');
    expect(canonicalJson(1.5e300)).toBe(JSON.stringify(1.5e300));
  });

  it('serializes negative zero as 0, like JSON.stringify', () => {
    expect(canonicalJson(-0)).toBe('0');
    expect(canonicalJson({ a: -0 })).toBe(canonicalJson({ a: 0 }));
  });

  it('omits undefined object values', () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  it('sorts keys by string comparison, not locale', () => {
    expect(canonicalJson({ b: 1, B: 2, a: 3, '10': 4, '9': 5 })).toBe('{"10":4,"9":5,"B":2,"a":3,"b":1}');
  });

  it('accepts null-prototype objects', () => {
    const o = Object.assign(Object.create(null) as Record<string, unknown>, { z: 1, a: 2 });
    expect(canonicalJson(o)).toBe('{"a":2,"z":1}');
  });

  it.each<[string, unknown]>([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['bigint', 1n],
    ['Date', new Date(0)],
    ['Map', new Map()],
    ['Set', new Set()],
    ['function', () => 1],
    ['symbol', Symbol('x')],
    ['class instance', classInstance],
    ['undefined', undefined],
    ['undefined array element', [1, undefined]],
    ['nested Date', { a: [{ b: new Date(0) }] }],
  ])('throws INTERNAL for %s', (_label, value) => {
    let caught: unknown;
    try {
      canonicalJson(value);
    } catch (e) {
      caught = e;
    }
    expect(isAppError(caught)).toBe(true);
    expect(isAppError(caught) && caught.code).toBe('INTERNAL');
  });

  it('round-trips JSON-safe values (property)', () => {
    fc.assert(
      fc.property(fc.jsonValue().map(withoutNegativeZero), (x) => {
        expect(JSON.parse(canonicalJson(x))).toEqual(x);
      }),
    );
  });

  it('is invariant under key permutation (property)', () => {
    const entriesAndShuffle = fc
      .uniqueArray(fc.tuple(fc.string(), fc.jsonValue()), { selector: ([key]) => key, maxLength: 12 })
      .chain((entries) =>
        fc.tuple(
          fc.constant(entries),
          fc.shuffledSubarray(entries, { minLength: entries.length, maxLength: entries.length }),
        ),
      );
    fc.assert(
      fc.property(entriesAndShuffle, ([entries, shuffled]) => {
        expect(canonicalJson(Object.fromEntries(shuffled))).toBe(canonicalJson(Object.fromEntries(entries)));
      }),
    );
  });
});
