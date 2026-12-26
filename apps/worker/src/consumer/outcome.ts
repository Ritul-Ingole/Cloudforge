import { backoffSeconds, classifyFailure } from '@cloudforge/application';
import type { FailureClass, OperationStatus, OperationType } from '@cloudforge/contracts';
import { sanitizeText } from '@cloudforge/core';
import { databaseNow, enqueueOutbox, fencedUpdateOperation } from '@cloudforge/db';
import type { TransitionService } from '@cloudforge/application';
import type { FencedKey, OperationRow } from '@cloudforge/db';
import type { WorkerDeps } from '../deps.js';
import type { HandlerOutcome } from './context.js';

/** The phase after which a provider mutation may have happened (QUEUE_AND_WORKER section 5). */
export const UNSAFE_PHASES: Readonly<Partial<Record<OperationType, string>>> = {
  apply: 'provision',
  destroy: 'destroy',
};

/** Phases in execution order, to tell which of two phases is further (QUEUE_AND_WORKER section 5). */
export const OPERATION_PHASES: Readonly<Record<OperationType, readonly string[]>> = {
  analyze: ['fetch_source', 'detect', 'store'],
  apply: ['verify_approval', 'provision', 'verify_health', 'finalize'],
  destroy: ['plan_destroy', 'ownership_check', 'destroy', 'verify_absent', 'finalize'],
  prepare: ['fetch_source', 'build', 'generate', 'plan', 'check', 'store'],
  reconcile: ['observe', 'compare', 'verify_health', 'finalize'],
};

/** Position of a phase; -1 for a phase the operation type does not know. */
export function phaseRank(type: OperationType, phase: string): number {
  return OPERATION_PHASES[type].indexOf(phase);
}

export type AttemptOutcome =
  'succeeded' | 'failed_retryable' | 'failed_permanent' | 'cancelled' | 'interrupted' | 'outcome_unknown';

export type OutcomeInput = {
  operation: OperationRow;
  key: FencedKey;
  attemptNumber: number;
  outcome: HandlerOutcome;
  /** Forces the failure class (the missing-handler case is non-retryable). */
  failureClass?: FailureClass;
};

const MAX_FAILURE_MESSAGE = 500;

type MoveExtra = Partial<
  Omit<Parameters<TransitionService['operation']>[1], 'organizationId' | 'operationId' | 'to'>
>;

/**
 * Records the outcome of an attempt in one transaction: fenced update first (it locks the row and
 * clears the lease), then the transition service, events, the attempt row and, for interrupted
 * work, a new outbox row. Throws `LeaseLostError` before any other write when the token is stale.
 * The caller deletes the queue message only after this resolves.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#6-failure-classification-and-retries
 */
export async function recordOutcome(deps: WorkerDeps, input: OutcomeInput): Promise<AttemptOutcome> {
  const { operation: op, key, attemptNumber, outcome } = input;
  let recorded: AttemptOutcome = 'succeeded';
  await deps.db.withTransaction(async (tx) => {
    await fencedUpdateOperation(tx, key, { releaseLease: true });
    const org = tx.forOrg(op.organizationId);
    const row = await org.operations.get(op.id);
    if (row === null) throw new Error('The operation disappeared.');
    const cancelRequested = row.status === 'cancel_requested';
    const transitions = deps.services.transitions;
    const move = (to: OperationStatus, extra: MoveExtra = {}) =>
      transitions.operation(tx, { organizationId: op.organizationId, operationId: op.id, to, ...extra });
    const finish = async (attempt: AttemptOutcome, failureCode: string | null): Promise<void> => {
      recorded = attempt;
      await org.operationAttempts.finish(op.id, attemptNumber, {
        outcome: attempt,
        failureCode,
        finishedAt: await databaseNow(tx),
      });
    };

    switch (outcome.kind) {
      case 'succeeded':
        await outcome.commit?.(tx); // after the fenced update, before the move
        await move('succeeded', { result: outcome.result });
        await finish('succeeded', null);
        return;

      case 'failed': {
        if (cancelRequested) {
          await move('cancelled');
          await finish('cancelled', outcome.code);
          return;
        }
        const classified = classifyFailure(outcome.code, row.phase, row.type);
        const failureClass = input.failureClass ?? classified.class;
        const failure = {
          code: outcome.code,
          class: failureClass,
          message: sanitizeText(outcome.message, { maxLength: MAX_FAILURE_MESSAGE }),
        };
        if (failureClass === 'uncertain') {
          await move('outcome_unknown', { failure });
          await finish('outcome_unknown', outcome.code);
          return;
        }
        // The attempt that just ended is `row.attemptCount`; retry only while it is below the cap.
        const cap = Math.min(classified.maxAttempts, row.maxAttempts);
        if (failureClass === 'retryable' && row.attemptCount < cap) {
          const next = await databaseNow(tx);
          next.setTime(next.getTime() + backoffSeconds(row.attemptCount, deps.random) * 1000);
          await move('retry_wait', { failure, nextAttemptAt: next });
          await finish('failed_retryable', outcome.code);
          return;
        }
        await outcome.commit?.(tx); // terminal failure only: after the fenced update, before the move
        await move('failed', { failure });
        await finish('failed_permanent', outcome.code);
        return;
      }

      case 'cancelled':
        if (!cancelRequested) await move('cancel_requested');
        await move('cancelled');
        await finish('cancelled', null);
        return;

      case 'interrupted':
        if (cancelRequested) {
          await move('cancelled');
          await finish('cancelled', null);
          return;
        }
        await fencedUpdateOperation(tx, key, { decrementAttemptCount: true });
        await move('queued', { nextAttemptAt: await databaseNow(tx) });
        await enqueueOutbox(tx, {
          organizationId: op.organizationId,
          operationId: op.id,
          correlationId: op.correlationId,
        });
        await finish('interrupted', null);
        return;

      case 'outcome_unknown':
        await move('outcome_unknown', {
          failure: {
            code: outcome.code,
            class: 'uncertain',
            message: sanitizeText(outcome.message, { maxLength: MAX_FAILURE_MESSAGE }),
          },
        });
        await finish('outcome_unknown', outcome.code);
        return;
    }
  });
  return recorded;
}
