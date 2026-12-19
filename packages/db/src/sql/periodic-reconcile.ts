import type { Db } from '../db.js';
import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';

export type ReconcileCandidate = { id: string; organizationId: string };

/** An `aws` environment is reconciled at most this often. */
const AWS_MIN_AGE_MINUTES = 15;

/**
 * Lists up to `limit` environments that periodic reconciliation may check: `ready` or `degraded`, no active
 * operation, no delete intent, not deleted. An `aws` environment is listed only when its newest reconcile
 * operation is at least 15 minutes old (by the caller's clock). Ordered by the time of the newest
 * reconcile operation, oldest first (never reconciled first), then by id in code-point order. Read-only: the caller claims the mutex in its
 * own transaction, which re-checks the state.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export async function listReconcileCandidates(
  db: Db | TxDb,
  now: Date,
  limit = 5,
): Promise<ReconcileCandidate[]> {
  const rows = await clientOf(db).$queryRaw<{ id: string; organization_id: string }[]>`
    SELECT e.id::text AS id, e.organization_id::text AS organization_id
      FROM environments e
      JOIN deployment_targets t ON t.organization_id = e.organization_id AND t.id = e.target_id
      LEFT JOIN LATERAL (
        SELECT max(o.created_at) AS last_at
          FROM operations o
         WHERE o.organization_id = e.organization_id AND o.environment_id = e.id AND o.type = 'reconcile'
      ) l ON true
     WHERE e.status IN ('ready', 'degraded')
       AND e.active_operation_id IS NULL
       AND e.delete_requested_at IS NULL
       AND e.deleted_at IS NULL
       AND (t.kind <> 'aws' OR l.last_at IS NULL
            OR l.last_at <= ${now}::timestamptz - make_interval(mins => ${AWS_MIN_AGE_MINUTES}::int))
     ORDER BY l.last_at ASC NULLS FIRST, e.id::text COLLATE "C"
     LIMIT ${limit}`;
  return rows.map((r) => ({ id: r.id, organizationId: r.organization_id }));
}
