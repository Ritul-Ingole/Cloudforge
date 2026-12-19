import type { Db } from '../db.js';
import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';

/** Length of a lease. Every heartbeat moves the expiry to now + this many seconds. */
export const LEASE_SECONDS = 90;

/** Thrown when a fenced write finds no row: another worker owns the operation now. */
export class LeaseLostError extends Error {
  constructor(message = 'The operation lease was lost.') {
    super(message);
    this.name = 'LeaseLostError';
  }
}

/** Identifies one lease: the operation and the fencing token the worker received. */
export type FencedKey = { id: string; organizationId: string; fencingToken: bigint };

/** What a fenced update may change. An empty patch only proves (and locks) the lease. */
export type OperationFencedPatch = {
  phase?: string | null;
  /** Clears `lease_owner` and `lease_expires_at`. */
  releaseLease?: boolean;
  /** Gives the attempt back (interrupted work is not charged). */
  decrementAttemptCount?: boolean;
};

type LeaseRow = { fencing_token: bigint | number | string; attempt_count: number };

/**
 * Takes the lease of a queued operation with the SQL of QUEUE_AND_WORKER section 4. The database
 * clock decides `now()`. Returns null when another worker won the race or the operation is not due.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#4-consumer-algorithm
 */
export async function acquireOperationLease(
  db: Db,
  input: { operationId: string; organizationId: string; workerId: string },
): Promise<{ fencingToken: bigint; attemptCount: number } | null> {
  const rows = await db.raw.query<LeaseRow>(
    `UPDATE operations
        SET status = 'running', lease_owner = $1, lease_expires_at = now() + interval '${String(LEASE_SECONDS)} seconds',
            fencing_token = fencing_token + 1, attempt_count = attempt_count + 1,
            started_at = COALESCE(started_at, now()), updated_at = now()
      WHERE id = $2::uuid AND organization_id = $3::uuid AND status = 'queued'
        AND (next_attempt_at IS NULL OR next_attempt_at <= now())
      RETURNING fencing_token, attempt_count`,
    [input.workerId, input.operationId, input.organizationId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return { fencingToken: BigInt(row.fencing_token), attemptCount: row.attempt_count };
}

/**
 * Heartbeat: moves the lease expiry forward. Returns null when the token no longer owns the
 * operation (the lease is lost), otherwise the time cancellation was requested, if any.
 */
export async function extendLease(
  db: Db,
  key: FencedKey,
): Promise<{ cancelRequestedAt: Date | null } | null> {
  const rows = await db.raw.query<{ cancel_requested_at: Date | null }>(
    `UPDATE operations
        SET lease_expires_at = now() + interval '${String(LEASE_SECONDS)} seconds', updated_at = now()
      WHERE id = $1::uuid AND organization_id = $2::uuid AND fencing_token = $3::bigint
        AND status IN ('running', 'cancel_requested')
      RETURNING cancel_requested_at`,
    [key.id, key.organizationId, key.fencingToken],
  );
  const row = rows[0];
  return row === undefined ? null : { cancelRequestedAt: row.cancel_requested_at };
}

/**
 * Updates the operation only while `fencing_token` matches and the status is running or
 * cancel_requested. Zero rows means the lease is gone and throws `LeaseLostError`. The update locks
 * the row until the transaction ends, so write to other tables only after it succeeds.
 */
export async function fencedUpdateOperation(
  tx: TxDb,
  key: FencedKey,
  data: OperationFencedPatch,
): Promise<void> {
  const result = await clientOf(tx).operation.updateMany({
    where: {
      id: key.id,
      organizationId: key.organizationId,
      fencingToken: key.fencingToken,
      status: { in: ['running', 'cancel_requested'] },
    },
    data: {
      updatedAt: new Date(),
      ...(data.phase === undefined ? {} : { phase: data.phase }),
      ...(data.releaseLease === true ? { leaseOwner: null, leaseExpiresAt: null } : {}),
      ...(data.decrementAttemptCount === true ? { attemptCount: { decrement: 1 } } : {}),
    },
  });
  if (result.count !== 1) throw new LeaseLostError();
}

/** The database clock (`now()`, the start of the transaction). Used for `next_attempt_at`. */
export async function databaseNow(tx: TxDb): Promise<Date> {
  const rows = await clientOf(tx).$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
  const row = rows[0];
  if (row === undefined) throw new Error('The database returned no time.');
  return row.now;
}
