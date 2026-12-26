import type { ScheduledJob } from '../runner.js';

/** Reads the dead-letter depth into `cf_dlq_depth` (scheduler leader only) and logs an error while it is above 0. */
export const dlqMonitorJob: ScheduledJob = {
  name: 'dlq-monitor',
  intervalMs: 300_000,
  runOnStart: true,
  async run({ deps, logger }) {
    const depth = await deps.queue.dlqDepth();
    deps.telemetry.record('cf_dlq_depth', depth);
    if (depth > 0)
      logger.error({ depth }, 'the dead-letter queue is not empty (see RB-03: pnpm queue:dlq list)');
    return { depth };
  },
};
