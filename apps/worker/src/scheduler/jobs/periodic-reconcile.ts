import { isAppError } from '@cloudforge/core';
import { listReconcileCandidates } from '@cloudforge/db';
import type { ScheduledJob } from '../runner.js';

const BATCH = 5;
const TRANSACTION_TIMEOUT_MS = 30_000;

/**
 * Environments that are `ready` or `degraded`, have no active operation and no delete intent get a reconcile
 * operation with reason `periodic`: at most 5 per tick, the longest-unchecked first (an `aws` environment only
 * when its last reconcile is 15 minutes old). Each environment has its own transaction, which re-checks the
 * state. A busy environment is skipped, not an error.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export const periodicReconcileJob: ScheduledJob = {
  name: 'periodic-reconcile',
  intervalMs: 300_000,
  async run({ deps, now, logger }) {
    let claimed = 0;
    let skipped = 0;
    let failed = 0;
    for (const due of await listReconcileCandidates(deps.db, now(), BATCH)) {
      try {
        const queued = await deps.db.withTransaction(
          async (tx) => {
            const env = await tx.forOrg(due.organizationId).environments.lock(due.id);
            if (
              env === null ||
              env.activeOperationId !== null ||
              env.deleteRequestedAt !== null ||
              (env.status !== 'ready' && env.status !== 'degraded')
            ) {
              return false;
            }
            await deps.services.transitions.claimEnvironmentMutex(tx, {
              organizationId: due.organizationId,
              environmentId: due.id,
              operation: { type: 'reconcile', requestedBy: 'system:periodic-reconcile', reason: 'periodic' },
            });
            return true;
          },
          { timeoutMs: TRANSACTION_TIMEOUT_MS },
        );
        if (queued) claimed += 1;
        else skipped += 1;
      } catch (err) {
        if (isAppError(err) && err.code === 'ENVIRONMENT_BUSY') {
          skipped += 1;
          continue;
        }
        failed += 1;
        logger.warn({ err, environmentId: due.id }, 'periodic-reconcile: could not queue the reconcile');
      }
    }
    return { claimed, skipped, failed };
  },
};
