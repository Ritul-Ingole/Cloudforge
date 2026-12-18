import { describe, expect, it } from 'vitest';
import { Dec } from '../../src/cost/decimal.js';
import { assertProperty } from '../stages/helpers.js';
import fc from 'fast-check';

const d = (s: string) => Dec.parse(s);

describe('Dec.parse', () => {
  it('accepts digits with up to 9 decimals', () => {
    for (const s of ['0', '7', '0.5', '12.000000001', '0.123456789']) expect(d(s).toFixedTrim(9)).toBe(s);
  });

  it('rejects numbers, signs, exponents, spaces, empty and more than 9 decimals', () => {
    for (const s of ['', '-1', '+1', '1e3', ' 1', '1 ', '.5', '5.', '1.2.3', '0.1234567891', 'abc', '1,5']) {
      expect(() => d(s), s).toThrow();
    }
  });
});

describe('Dec arithmetic', () => {
  it('has no float drift: 0.1 + 0.2 = 0.3', () => {
    expect(d('0.1').add(d('0.2')).toFixedTrim(9)).toBe('0.3');
    expect(d('0.1').add(d('0.2')).cmp(d('0.3'))).toBe(0);
  });

  it('adds and multiplies large values exactly', () => {
    expect(d('999999999999999999.999999999').add(d('0.000000001')).toFixedTrim(9)).toBe(
      '1000000000000000000',
    );
    expect(d('123456789.123456789').mul(d('1000')).toFixedTrim(9)).toBe('123456789123.456789');
  });

  it('rounds half-up on mul', () => {
    expect(d('0.000000001').mul(d('0.5')).toFixedTrim(9)).toBe('0.000000001');
    expect(d('0.000000001').mul(d('0.4')).toFixedTrim(9)).toBe('0');
    expect(d('0.000000003').mul(d('0.5')).toFixedTrim(9)).toBe('0.000000002');
  });

  it('rounds half-up on div', () => {
    expect(d('1').div(d('3')).toFixedTrim(9)).toBe('0.333333333');
    expect(d('2').div(d('3')).toFixedTrim(9)).toBe('0.666666667');
    expect(d('0.12').div(d('730')).toFixedTrim(9)).toBe('0.000164384');
  });

  it('throws on division by zero', () => {
    expect(() => d('1').div(d('0'))).toThrow(/division by zero/);
  });

  it('compares', () => {
    expect(d('1').cmp(d('2'))).toBe(-1);
    expect(d('2').cmp(d('1'))).toBe(1);
    expect(d('1.0').cmp(d('1'))).toBe(0);
  });
});

describe('Dec.toFixedTrim', () => {
  it('trims trailing zeros and prints zero as "0"', () => {
    expect(d('0.040000').toFixedTrim(6)).toBe('0.04');
    expect(d('0').toFixedTrim(6)).toBe('0');
    expect(d('0.000').toFixedTrim(0)).toBe('0');
    expect(d('10').toFixedTrim(4)).toBe('10');
    expect(d('100.500').toFixedTrim(2)).toBe('100.5');
  });

  it('rounds half-up at dp', () => {
    expect(d('0.0000005').toFixedTrim(6)).toBe('0.000001');
    expect(d('0.0000004').toFixedTrim(6)).toBe('0');
    expect(d('0.15939595').toFixedTrim(4)).toBe('0.1594');
    expect(d('0.99999995').toFixedTrim(6)).toBe('1');
    expect(d('2.5').toFixedTrim(0)).toBe('3');
    expect(d('0.05').toFixedTrim(1)).toBe('0.1');
  });

  it('rejects a bad dp', () => {
    expect(() => d('1').toFixedTrim(-1)).toThrow();
    expect(() => d('1').toFixedTrim(10)).toThrow();
    expect(() => d('1').toFixedTrim(1.5)).toThrow();
  });

  it('addition matches exact integer math (property)', () => {
    assertProperty(
      fc.property(fc.nat({ max: 1_000_000_000 }), fc.nat({ max: 1_000_000_000 }), (a, b) => {
        const left = d(String(a))
          .add(d(String(b)))
          .toFixedTrim(0);
        return left === String(BigInt(a) + BigInt(b));
      }),
    );
  });
});
