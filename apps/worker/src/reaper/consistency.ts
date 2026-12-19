import type { Clock, Logger } from '@cloudforge/core';
import {
  claimStuckQueuedOperations,
  enqueueOutbox,
  repairStaleOperationMutexes,
  repairStalePlanMutexes,
  touchOperation,
} from '@cloudforge/db';
import type { Db } from '@cloudforge/db';

const CHECK_TRANSACTION_TIMEOUT_MS = 30_000;

/** In-memory counters until the metrics package arrives (CF-077): `cf_mutex_repairs_total`, `cf_requeue_total`. */
export const consistencyMetrics = { operationMutexRepairs: 0, planMutexRepairs: 0, requeued: 0 };

export type ConsistencyResult = { operationMutexRepairs: number; planMutexRepairs: number; requeued: number };

/**
 * The `consistency` job of QUEUE_AND_WORKER section 8, with `now` from `clock`:
 * - `active_operation_id` pointing at a missing or finished operation is cleared;
 * - `open_plan_id` pointing at a missing or terminal plan is cleared;
 * - a queued operation untouched for 5 minutes with no unpublished outbox row gets a new outbox row.
 * A repaired environment does not process a pending delete intent; the next terminal transition does.
 * The scheduler (CF-047) runs it every 60 s.
 */
export async function runConsistencyChecks(deps: {
  db: Db;
  clock: Clock;
  logger: Logger;
}): Promise<ConsistencyResult> {
  const result = await deps.db.withTransaction(
    async (tx) => {
      const now = deps.clock.now();
      const operationRepairs = await repairStaleOperationMutexes(tx, now);
      for (const repair of operationRepairs) {
        deps.logger.error(
          { environmentId: repair.environmentId, operationId: repair.referenceId },
          'cleared a stale operation mutex',
        );
      }
      const planRepairs = await repairStalePlanMutexes(tx, now);
      for (const repair of planRepairs) {
        deps.logger.error(
          { environmentId: repair.environmentId, planId: repair.referenceId },
          'cleared a stale open plan',
        );
      }
      const stuck = await claimStuckQueuedOperations(tx, now);
      for (const op of stuck) {
        await enqueueOutbox(tx, {
          organizationId: op.organizationId,
          operationId: op.id,
          correlationId: op.correlationId,
        });
        await touchOperation(tx, op.id, now);
        deps.logger.warn({ operationId: op.id }, 'requeued a stuck operation');
      }
      return {
        operationMutexRepairs: operationRepairs.length,
        planMutexRepairs: planRepairs.length,
        requeued: stuck.length,
      };
    },
    { timeoutMs: CHECK_TRANSACTION_TIMEOUT_MS },
  );
  consistencyMetrics.operationMutexRepairs += result.operationMutexRepairs;
  consistencyMetrics.planMutexRepairs += result.planMutexRepairs;
  consistencyMetrics.requeued += result.requeued;
  return result;
}
