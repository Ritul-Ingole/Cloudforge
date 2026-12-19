import { listDueEnvironments } from '@cloudforge/db';
import type { ScheduledJob } from '../runner.js';

const BATCH = 50;
const TRANSACTION_TIMEOUT_MS = 30_000;

/**
 * Environments past `expires_at` (by the injected clock) get a delete request with reason `ttl`, raised by
 * `system:ttl`. The request runs the same intent rules as a manual delete (STATE_MACHINES sections 6 and 7).
 * The due rows are listed first; each request has its own transaction, so one failure leaves the others alone.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export const ttlExpiryJob: ScheduledJob = {
  name: 'ttl-expiry',
  intervalMs: 60_000,
  async run({ deps, now, logger }) {
    const at = now();
    let requested = 0;
    let failed = 0;
    for (const due of await listDueEnvironments(deps.db, at, BATCH)) {
      try {
        await deps.db.withTransaction(
          (tx) =>
            deps.services.environmentIntents.requestDelete(
              {
                organizationId: due.organizationId,
                environmentId: due.id,
                reason: 'ttl',
                actor: { type: 'system', id: 'ttl' },
              },
              tx,
            ),
          { timeoutMs: TRANSACTION_TIMEOUT_MS },
        );
        requested += 1;
      } catch (err) {
        failed += 1;
        logger.warn({ err, environmentId: due.id }, 'ttl-expiry: could not request the delete');
      }
    }
    return { requested, failed };
  },
};
