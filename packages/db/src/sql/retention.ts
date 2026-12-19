import type { Db } from '../db.js';

/** Rows deleted per statement. */
export const RETENTION_BATCH_SIZE = 1000;

/** The cursor whose `updated_at` records the last completed daily run. It never limits `domain_events`. */
export const RETENTION_CURSOR = 'retention';

export type RetentionRule = {
  /** Key of the counters returned by `runRetention`. */
  name: string;
  /** A fixed table name; never user input. */
  table: string;
  /** SQL condition on the rows to delete. `$1` is the current time. */
  where: string;
  /** `hourly` rules run on every wake of the job, `daily` rules once a day. */
  cadence: 'hourly' | 'daily';
};

/**
 * What is deleted and when (DATA_MODEL section 10). One row per table; the order matters where tables
 * refer to each other (proposals and diagnoses go before the AI requests they point at).
 *
 * Never listed on purpose: `audit_events` (the task's security gate forbids deleting them although
 * DATA_MODEL says 365 days), `operations`, `artifacts` (files are removed by the code that creates
 * them) and unpublished `outbox_messages`.
 *
 * @see docs/specs/DATA_MODEL.md#10-retention-backup-and-restore
 */
export const RETENTION_RULES: readonly RetentionRule[] = [
  { name: 'idempotency_records', table: 'idempotency_records', where: 'expires_at < $1', cadence: 'hourly' },
  {
    name: 'operation_log_lines',
    table: 'operation_log_lines',
    where: `ts < $1 - interval '14 days'`,
    cadence: 'daily',
  },
  {
    // At most the smallest position of any cursor except the retention marker, so nobody loses events.
    name: 'domain_events',
    table: 'domain_events',
    where: `occurred_at < $1 - interval '30 days'
      AND NOT EXISTS (SELECT 1 FROM event_cursors c WHERE c.name <> '${RETENTION_CURSOR}' AND c.last_seq < domain_events.seq)`,
    cadence: 'daily',
  },
  { name: 'ai_proposals', table: 'ai_proposals', where: 'expires_at < $1', cadence: 'daily' },
  { name: 'ai_diagnoses', table: 'ai_diagnoses', where: 'expires_at < $1', cadence: 'daily' },
  {
    name: 'ai_requests',
    table: 'ai_requests',
    where: `created_at < $1 - interval '90 days'
      AND NOT EXISTS (SELECT 1 FROM ai_proposals p WHERE p.ai_request_id = ai_requests.id)
      AND NOT EXISTS (SELECT 1 FROM ai_diagnoses d WHERE d.ai_request_id = ai_requests.id)`,
    cadence: 'daily',
  },
  {
    name: 'inbound_webhook_deliveries',
    table: 'inbound_webhook_deliveries',
    where: `received_at < $1 - interval '30 days'`,
    cadence: 'daily',
  },
  {
    name: 'sessions',
    table: 'sessions',
    where: `LEAST(idle_expires_at, absolute_expires_at) < $1 - interval '1 day'
      OR revoked_at < $1 - interval '1 day'`,
    cadence: 'daily',
  },
  {
    name: 'outbox_messages',
    table: 'outbox_messages',
    where: `published_at IS NOT NULL AND published_at < $1 - interval '7 days'`,
    cadence: 'daily',
  },
];

export type RetentionResult = {
  deleted: Record<string, number>;
  statements: number;
  /** False when the signal aborted the run between batches. */
  completed: boolean;
};

/**
 * Deletes expired rows in batches of `batchSize` (default 1000) per statement. Hourly rules always
 * run; daily rules only when `daily` is true. `now` comes from the caller's clock. The signal is
 * checked between batches.
 */
export async function runRetention(
  db: Db,
  opts: { now: Date; daily: boolean; batchSize?: number; signal?: AbortSignal },
): Promise<RetentionResult> {
  const batchSize = opts.batchSize ?? RETENTION_BATCH_SIZE;
  const result: RetentionResult = { deleted: {}, statements: 0, completed: true };
  for (const rule of RETENTION_RULES) {
    if (rule.cadence === 'daily' && !opts.daily) continue;
    result.deleted[rule.name] = 0;
    const where = rule.where.replaceAll('$1', '$1::timestamptz');
    const sql = `WITH doomed AS (
        DELETE FROM ${rule.table}
         WHERE ctid = ANY(ARRAY(SELECT ctid FROM ${rule.table} WHERE ${where} LIMIT $2::int))
        RETURNING 1)
      SELECT count(*)::int AS n FROM doomed`;
    for (;;) {
      if (opts.signal?.aborted === true) return { ...result, completed: false };
      const rows = await db.raw.query<{ n: number }>(sql, [opts.now, batchSize]);
      const n = rows[0]?.n ?? 0;
      result.statements += 1;
      result.deleted[rule.name] = (result.deleted[rule.name] ?? 0) + n;
      if (n < batchSize) break;
    }
  }
  return result;
}

/** When the last daily run finished (the `retention` cursor's `updated_at`); null when there was none. */
export async function lastRetentionRun(db: Db): Promise<Date | null> {
  const rows = await db.raw.query<{ updated_at: Date }>(
    `SELECT updated_at FROM event_cursors WHERE name = $1`,
    [RETENTION_CURSOR],
  );
  return rows[0]?.updated_at ?? null;
}

/** Records a completed daily run at `now` (the caller's clock). */
export async function recordRetentionRun(db: Db, now: Date): Promise<void> {
  await db.raw.query(
    `INSERT INTO event_cursors (name, last_seq, updated_at) VALUES ($1, 0, $2::timestamptz)
     ON CONFLICT (name) DO UPDATE SET updated_at = EXCLUDED.updated_at`,
    [RETENTION_CURSOR, now],
  );
}
