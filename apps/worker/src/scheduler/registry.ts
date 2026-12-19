import { consistencyJob } from './jobs/consistency.js';
import { dlqMonitorJob } from './jobs/dlq-monitor.js';
import { leaseReaperJob } from './jobs/lease-reaper.js';
import { outboxLagJob } from './jobs/outbox-lag.js';
import { retentionJob } from './jobs/retention.js';
import { retryDispatchJob } from './jobs/retry-dispatch.js';
import type { ScheduledJob } from './runner.js';

/**
 * Every scheduled job. Later tasks append: `approval-expiry` and `plan-expiry` (CF-051), `ttl-expiry`
 * (CF-053), `periodic-reconcile` and `orphan-scan` (CF-054).
 */
export const SCHEDULED_JOBS: ScheduledJob[] = [
  retryDispatchJob,
  leaseReaperJob,
  consistencyJob,
  dlqMonitorJob,
  outboxLagJob,
  retentionJob,
];
