import { approvalExpiryJob } from './jobs/approval-expiry.js';
import { consistencyJob } from './jobs/consistency.js';
import { dlqMonitorJob } from './jobs/dlq-monitor.js';
import { leaseReaperJob } from './jobs/lease-reaper.js';
import { outboxLagJob } from './jobs/outbox-lag.js';
import { planExpiryJob } from './jobs/plan-expiry.js';
import { retentionJob } from './jobs/retention.js';
import { retryDispatchJob } from './jobs/retry-dispatch.js';
import { ttlExpiryJob } from './jobs/ttl-expiry.js';
import type { ScheduledJob } from './runner.js';

/**
 * Every scheduled job. Later tasks append: `periodic-reconcile` and `orphan-scan` (CF-054).
 */
export const SCHEDULED_JOBS: ScheduledJob[] = [
  retryDispatchJob,
  leaseReaperJob,
  approvalExpiryJob,
  planExpiryJob,
  consistencyJob,
  dlqMonitorJob,
  outboxLagJob,
  retentionJob,
  ttlExpiryJob,
];
