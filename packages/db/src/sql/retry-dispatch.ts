import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';

export type DueRetry = { id: string; organizationId: string };

/**
 * Locks up to `limit` operations in `retry_wait` whose `next_attempt_at` is at or before `now`, with
 * `FOR UPDATE SKIP LOCKED`. `now` comes from the caller's clock.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export async function claimDueRetries(tx: TxDb, now: Date, limit = 50): Promise<DueRetry[]> {
  const rows = await clientOf(tx).$queryRaw<{ id: string; organization_id: string }[]>`
    SELECT id::text AS id, organization_id::text AS organization_id
      FROM operations
     WHERE status = 'retry_wait' AND next_attempt_at <= ${now}::timestamptz
     ORDER BY next_attempt_at
     LIMIT ${limit}
       FOR UPDATE SKIP LOCKED`;
  return rows.map((r) => ({ id: r.id, organizationId: r.organization_id }));
}
