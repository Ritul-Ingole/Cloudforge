import { FAILURE_CODES } from '@cloudforge/contracts';
import type { FailureCode } from '@cloudforge/contracts';
import { describe, expect, it } from 'vitest';
import { backoffSeconds, classifyFailure } from '../src/domain/failures.js';

// Copied from docs/specs/ERRORS.md section 3: code, class column, and the "max N" it names.
// `max` is the number written in the table: retries, so attempts are max + 1.
const ERRORS_TABLE: readonly (readonly [FailureCode, string, number | null])[] = [
  ['SOURCE_FETCH_FAILED', 'retryable', null],
  ['REPO_TOO_LARGE', 'non_retryable', null],
  ['TRUSTED_REPOSITORY_REQUIRED', 'non_retryable', null],
  ['BUILD_FAILED', 'non_retryable', null],
  ['BUILD_TIMEOUT', 'retryable', 1],
  ['BUILD_INFRA_ERROR', 'retryable', null],
  ['TF_INIT_FAILED', 'retryable', null],
  ['TF_PLAN_FAILED', 'non_retryable', null],
  ['TF_LOCK_HELD', 'retryable', null],
  ['TF_PLAN_STALE', 'non_retryable', null],
  ['TF_APPLY_FAILED', 'non_retryable', null],
  ['TF_DESTROY_FAILED', 'retryable', 3],
  ['TF_TIMEOUT', 'uncertain', null],
  ['TF_OUTCOME_UNKNOWN', 'uncertain', null],
  ['TF_STATE_MISMATCH', 'uncertain', null],
  ['PLAN_NONCONFORMING', 'non_retryable', null],
  ['POLICY_DENIED_EXECUTION', 'non_retryable', null],
  ['APPROVAL_INVALID_AT_EXECUTION', 'non_retryable', null],
  ['HEALTH_CHECK_FAILED', 'non_retryable', null],
  ['HEALTH_CHECK_TIMEOUT', 'non_retryable', null],
  ['DESTROY_OWNERSHIP_VIOLATION', 'non_retryable', null],
  ['PROVIDER_THROTTLED', 'retryable', null],
  ['PROVIDER_AUTH_FAILED', 'non_retryable', null],
  ['TARGET_GUARD_BLOCKED', 'non_retryable', null],
  ['TARGET_UNAVAILABLE', 'retryable', null],
  ['LEASE_LOST', '(attempt outcome)', null],
  ['CANCELLED', '(terminal)', null],
  ['INTERNAL_WORKER_ERROR', 'retryable', 2],
];

describe('classifyFailure', () => {
  it('the copied ERRORS section 3 table covers exactly the codes in FAILURE_CODES', () => {
    expect(ERRORS_TABLE.map(([code]) => code).sort()).toEqual(Object.keys(FAILURE_CODES).sort());
  });

  it.each(ERRORS_TABLE)('%s has the class written in ERRORS section 3', (code, text) => {
    const expected = ['retryable', 'non_retryable', 'uncertain'].includes(text) ? text : 'non_retryable';
    expect(classifyFailure(code, null, 'reconcile').class).toBe(expected);
  });

  it.each(ERRORS_TABLE.filter(([, , max]) => max !== null))(
    '%s allows its "max N" retries, so N + 1 attempts',
    (code, _text, max) => {
      // reconcile and destroy allow enough attempts that only the code limits the result
      expect(classifyFailure(code, null, 'destroy').maxAttempts).toBe(Math.min(4, (max ?? 0) + 1));
      expect(classifyFailure(code, null, 'reconcile').maxAttempts).toBe(Math.min(3, (max ?? 0) + 1));
    },
  );

  it('BUILD_TIMEOUT 2, TF_DESTROY_FAILED 4 and INTERNAL_WORKER_ERROR 3 attempts', () => {
    expect(classifyFailure('BUILD_TIMEOUT', 'build', 'prepare').maxAttempts).toBe(2);
    expect(classifyFailure('TF_DESTROY_FAILED', 'destroy', 'destroy').maxAttempts).toBe(4);
    expect(classifyFailure('INTERNAL_WORKER_ERROR', null, 'apply').maxAttempts).toBe(3);
  });

  it('codes without a limit get the attempts of the operation type', () => {
    const attempts = (type: Parameters<typeof classifyFailure>[2]) =>
      classifyFailure('SOURCE_FETCH_FAILED', null, type).maxAttempts;
    expect([attempts('analyze'), attempts('prepare'), attempts('apply')]).toEqual([3, 3, 3]);
    expect([attempts('destroy'), attempts('reconcile')]).toEqual([4, 3]);
  });

  it('an apply at or after provision is never retried, before it up to 3 attempts', () => {
    for (const phase of ['provision', 'verify_health', 'finalize']) {
      expect(classifyFailure('PROVIDER_THROTTLED', phase, 'apply').maxAttempts).toBe(1);
    }
    for (const phase of [null, 'verify_approval']) {
      expect(classifyFailure('PROVIDER_THROTTLED', phase, 'apply').maxAttempts).toBe(3);
    }
  });

  it('a destroy keeps its 4 attempts in the destroy phase', () => {
    expect(classifyFailure('TF_LOCK_HELD', 'destroy', 'destroy').maxAttempts).toBe(4);
  });
});

describe('backoffSeconds', () => {
  const delays = [10, 30, 90, 270, 600]; // min(600, 10 * 3^(attempt - 1)) for attempts 1 to 5

  it('with random 1 waits the whole delay', () => {
    expect([1, 2, 3, 4, 5].map((n) => backoffSeconds(n, () => 1))).toEqual(delays);
  });

  it('with random 0 waits half the delay', () => {
    expect([1, 2, 3, 4, 5].map((n) => backoffSeconds(n, () => 0))).toEqual(delays.map((d) => d / 2));
  });

  it('rounds to the nearest second', () => {
    expect(backoffSeconds(1, () => 0.5)).toBe(8); // 5 + 2.5 = 7.5
    expect(backoffSeconds(2, () => 0.5)).toBe(23); // 15 + 7.5 = 22.5
  });

  it('never exceeds 600 seconds, however many attempts', () => {
    expect(backoffSeconds(9, () => 1)).toBe(600);
    expect(backoffSeconds(40, () => 1)).toBe(600);
  });

  it('treats an attempt below 1 as the first', () => {
    expect(backoffSeconds(0, () => 1)).toBe(10);
  });
});
