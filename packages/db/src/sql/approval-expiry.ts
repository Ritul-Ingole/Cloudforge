import type { Db } from '../db.js';
import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';

export type DueApproval = { id: string; organizationId: string };

/**
 * Lists up to `limit` active approvals whose `expires_at` is at or before `now`, oldest first. Read-only:
 * the caller processes each row in its own transaction and re-checks the status there. `now` comes from
 * the caller's clock.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export async function listDueApprovals(db: Db | TxDb, now: Date, limit = 50): Promise<DueApproval[]> {
  const rows = await clientOf(db).$queryRaw<{ id: string; organization_id: string }[]>`
    SELECT id::text AS id, organization_id::text AS organization_id
      FROM approvals
     WHERE status = 'active' AND expires_at <= ${now}::timestamptz
     ORDER BY expires_at, id
     LIMIT ${limit}`;
  return rows.map((r) => ({ id: r.id, organizationId: r.organization_id }));
}
