import { sanitizeLine } from '@cloudforge/core';
import type { Db } from '../db.js';
import { OUTBOX_TOPIC_OPERATIONS } from '../writers/outbox.js';
import { clientOf } from '../tx.js';
import type { TxDb } from '../tx.js';

/** Rows that fail this many times are retried only every `SLOW_RETRY_SECONDS`. */
export const SLOW_RETRY_AFTER_ATTEMPTS = 10;
export const SLOW_RETRY_SECONDS = 30;
const MAX_ERROR_LENGTH = 500;

export type OutboxRow = {
  id: string;
  seq: bigint;
  organizationId: string;
  messageType: string;
  payload: unknown;
};

type ClaimedRow = {
  id: string;
  seq: bigint;
  organization_id: string;
  message_type: string;
  payload: unknown;
};

/**
 * Locks up to `limit` unpublished operation rows in `seq` order with `FOR UPDATE SKIP LOCKED`, so
 * two relays never claim the same row. The locks last until the transaction ends. Also sets a 10 s
 * statement timeout for the transaction.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#7-outbox-relay
 */
export async function claimOutboxBatch(tx: TxDb, limit = 10): Promise<OutboxRow[]> {
  const client = clientOf(tx);
  await client.$executeRawUnsafe(`SET LOCAL statement_timeout = '10s'`);
  const rows = await client.$queryRaw<ClaimedRow[]>`
    SELECT id::text AS id, seq, organization_id::text AS organization_id, message_type, payload
      FROM outbox_messages
     WHERE published_at IS NULL AND available_at <= now() AND topic = ${OUTBOX_TOPIC_OPERATIONS}
     ORDER BY seq
     LIMIT ${limit}
       FOR UPDATE SKIP LOCKED`;
  return rows.map((r) => ({
    id: r.id,
    seq: r.seq,
    organizationId: r.organization_id,
    messageType: r.message_type,
    payload: r.payload,
  }));
}

/** Marks rows as published (`published_at = now()`). */
export async function markPublished(tx: TxDb, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await clientOf(tx).$executeRaw`
    UPDATE outbox_messages SET published_at = now() WHERE id = ANY(${ids}::uuid[])`;
}

/**
 * Records a failed publish: `publish_attempts + 1` and a sanitized `last_error` (at most 500
 * characters). From the 10th failure on, `available_at` moves 30 s ahead; before that the row stays
 * eligible at the next tick.
 */
export async function markFailed(tx: TxDb, failures: { id: string; error: string }[]): Promise<void> {
  const client = clientOf(tx);
  for (const failure of failures) {
    const error = sanitizeLine(failure.error).slice(0, MAX_ERROR_LENGTH);
    await client.$executeRaw`
      UPDATE outbox_messages
         SET publish_attempts = publish_attempts + 1,
             last_error = ${error},
             available_at = CASE WHEN publish_attempts + 1 >= ${SLOW_RETRY_AFTER_ATTEMPTS}
                                 THEN now() + make_interval(secs => ${SLOW_RETRY_SECONDS})
                                 ELSE available_at END
       WHERE id = ${failure.id}::uuid`;
  }
}

/** Age in seconds of the oldest unpublished operation row by the database clock; 0 when none. */
export async function outboxLagSeconds(db: Db): Promise<number> {
  const rows = await db.raw.query<{ lag: number }>(
    `SELECT COALESCE(EXTRACT(EPOCH FROM (now() - MIN(created_at))), 0)::float8 AS lag
       FROM outbox_messages WHERE published_at IS NULL AND topic = $1`,
    [OUTBOX_TOPIC_OPERATIONS],
  );
  return rows[0]?.lag ?? 0;
}
