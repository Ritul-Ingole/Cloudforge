import { lastRetentionRun, recordRetentionRun, runRetention } from '@cloudforge/db';
import type { ScheduledJob } from '../runner.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const RUN_HOUR_UTC = 3;

/**
 * Whether the daily deletes are due: there was no run, the last one is 24 h old or older, or it
 * finished before today's 03:00 UTC and it is now 03:00 UTC or later.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export function retentionDue(now: Date, lastRun: Date | null): boolean {
  if (lastRun === null) return true;
  if (now.getTime() - lastRun.getTime() >= DAY_MS) return true;
  const todayAtThree = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), RUN_HOUR_UTC);
  return now.getTime() >= todayAtThree && lastRun.getTime() < todayAtThree;
}

/**
 * Wakes every hour. Hourly rules (idempotency records) run each time; the daily rules run when
 * `retentionDue`, and the last run is recorded only after they completed, so a failure is retried at
 * the next wake. The job starts on boot, which covers "last run older than 24 h".
 */
export const retentionJob: ScheduledJob = {
  name: 'retention',
  intervalMs: 3_600_000,
  runOnStart: true,
  async run({ deps, signal, now }) {
    const at = now();
    const daily = retentionDue(at, await lastRetentionRun(deps.db));
    const result = await runRetention(deps.db, { now: at, daily, signal });
    if (daily && result.completed) await recordRetentionRun(deps.db, at);
    return { ...result.deleted, statements: result.statements, daily: daily ? 1 : 0 };
  },
};
