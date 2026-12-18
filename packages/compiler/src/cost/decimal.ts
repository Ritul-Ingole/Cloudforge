import { AppError } from '@cloudforge/core';

/** Decimal digits kept by `Dec`. */
const SCALE_DIGITS = 9;
const SCALE = 10n ** 9n;
const DECIMAL = /^\d+(\.\d{1,9})?$/;

/**
 * Non-negative fixed-point decimal for money and quantities. The value is a `bigint` scaled by 10^9.
 * It parses strings only, never numbers, so no floating point is involved. `mul` and `div` round
 * half-up to 9 decimals.
 *
 * @see docs/specs/POLICY_AND_COST.md#5-cost-estimation-algorithm
 */
export class Dec {
  private constructor(private readonly scaled: bigint) {}

  static readonly ZERO = new Dec(0n);

  /** Parses `^\d+(\.\d{1,9})?$`. Anything else throws `AppError('INTERNAL')`. */
  static parse(text: string): Dec {
    if (!DECIMAL.test(text)) throw new AppError('INTERNAL', `Dec.parse: not a decimal string: "${text}"`);
    const [whole = '0', fraction = ''] = text.split('.');
    return new Dec(BigInt(whole) * SCALE + BigInt(fraction.padEnd(SCALE_DIGITS, '0')));
  }

  add(other: Dec): Dec {
    return new Dec(this.scaled + other.scaled);
  }

  mul(other: Dec): Dec {
    return new Dec(roundDiv(this.scaled * other.scaled, SCALE));
  }

  /** Throws `AppError('INTERNAL')` on division by zero. */
  div(other: Dec): Dec {
    if (other.scaled === 0n) throw new AppError('INTERNAL', 'Dec.div: division by zero');
    return new Dec(roundDiv(this.scaled * SCALE, other.scaled));
  }

  cmp(other: Dec): -1 | 0 | 1 {
    if (this.scaled < other.scaled) return -1;
    return this.scaled > other.scaled ? 1 : 0;
  }

  /** Rounds half-up at `dp` decimals (0 to 9) and trims trailing zeros: `0.040000` gives `0.04`, zero gives `0`. */
  toFixedTrim(dp: number): string {
    if (!Number.isInteger(dp) || dp < 0 || dp > SCALE_DIGITS) {
      throw new AppError('INTERNAL', `Dec.toFixedTrim: dp must be an integer from 0 to 9, got ${String(dp)}`);
    }
    const keep = 10n ** BigInt(dp);
    const rounded = roundDiv(this.scaled * keep, SCALE);
    const whole = (rounded / keep).toString();
    const fraction = (rounded % keep).toString().padStart(dp, '0').replace(/0+$/, '');
    return fraction === '' ? whole : `${whole}.${fraction}`;
  }
}

/** `numerator / denominator` rounded half-up (both positive). */
function roundDiv(numerator: bigint, denominator: bigint): bigint {
  return (numerator * 2n + denominator) / (denominator * 2n);
}
