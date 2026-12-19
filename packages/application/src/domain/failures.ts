import { FAILURE_CODES } from '@cloudforge/contracts';
import type { FailureClass, FailureCode, OperationType } from '@cloudforge/contracts';
import { OPERATION_MAX_ATTEMPTS } from './state-machines.js';

/**
 * Apply phases from which a failure is never retried: `provision` may have changed the provider, and
 * the phases after it must not run the mutation again (STATE_MACHINES section 4.1).
 */
const APPLY_NO_RETRY_PHASES: readonly string[] = ['provision', 'verify_health', 'finalize'];

const MAX_DELAY_SECONDS = 600;
const BASE_DELAY_SECONDS = 10;

/**
 * The class of a failure code and the number of attempts the operation may use for it.
 *
 * ERRORS section 3 writes "max N" for some codes. The pack text is ambiguous; the owner decided that N
 * counts retries, so the attempts are N + 1 (`BUILD_TIMEOUT` 2, `TF_DESTROY_FAILED` 4,
 * `INTERNAL_WORKER_ERROR` 3). `FAILURE_CODES[code].maxAttempts` holds N. The result is capped by the
 * operation type (`OPERATION_MAX_ATTEMPTS`); an apply at or after `provision` gets 1. A code without
 * a class (`LEASE_LOST`, `CANCELLED`) is non-retryable.
 *
 * @see docs/specs/ERRORS.md#3-operation-failure-codes
 */
export function classifyFailure(
  code: FailureCode,
  phase: string | null,
  type: OperationType,
): { class: FailureClass; maxAttempts: number } {
  const entry: { class: FailureClass | null; maxAttempts?: number } = FAILURE_CODES[code];
  const failureClass = entry.class ?? 'non_retryable';
  let maxAttempts = OPERATION_MAX_ATTEMPTS[type];
  if (entry.maxAttempts !== undefined) maxAttempts = Math.min(maxAttempts, entry.maxAttempts + 1);
  if (type === 'apply' && phase !== null && APPLY_NO_RETRY_PHASES.includes(phase)) maxAttempts = 1;
  return { class: failureClass, maxAttempts };
}

/**
 * Seconds to wait before attempt `attempt + 1`: `min(600, 10 * 3^(attempt - 1))` with equal jitter,
 * `delay / 2 + random() * delay / 2`, rounded to the nearest whole second. `random` returns a number
 * in [0, 1) and is injectable for tests.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#6-failure-classification-and-retries
 */
export function backoffSeconds(attempt: number, random: () => number): number {
  const delay = Math.min(MAX_DELAY_SECONDS, BASE_DELAY_SECONDS * 3 ** (Math.max(1, attempt) - 1));
  return Math.round(delay / 2 + (random() * delay) / 2);
}
