import type { Db } from '../db.js';
import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';

export type DueEnvironment = { id: string; organizationId: string };

/**
 * Lists up to `limit` environments past `expires_at` (by the caller's clock) that are not being deleted,
 * not deleted, not in `needs_intervention` and carry no delete intent yet, oldest expiry first. Read-only:
 * the caller requests the delete in its own transaction, which re-checks the state.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export async function listDueEnvironments(db: Db | TxDb, now: Date, limit = 50): Promise<DueEnvironment[]> {
  const rows = await clientOf(db).$queryRaw<{ id: string; organization_id: string }[]>`
    SELECT id::text AS id, organization_id::text AS organization_id
      FROM environments
     WHERE expires_at <= ${now}::timestamptz
       AND status NOT IN ('deleting', 'deleted', 'needs_intervention')
       AND delete_requested_at IS NULL
       AND deleted_at IS NULL
     ORDER BY expires_at, id
     LIMIT ${limit}`;
  return rows.map((r) => ({ id: r.id, organizationId: r.organization_id }));
}
