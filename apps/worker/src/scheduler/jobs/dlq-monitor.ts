import type { ScheduledJob } from '../runner.js';

/** The last dead-letter depth the monitor saw (an in-memory gauge until CF-077). */
export const dlqMetrics = { depth: 0 };

/** Reads the dead-letter depth into a gauge and logs an error while it is above 0. */
export const dlqMonitorJob: ScheduledJob = {
  name: 'dlq-monitor',
  intervalMs: 300_000,
  runOnStart: true,
  async run({ deps, logger }) {
    const depth = await deps.queue.dlqDepth();
    dlqMetrics.depth = depth;
    if (depth > 0)
      logger.error({ depth }, 'the dead-letter queue is not empty (see RB-03: pnpm queue:dlq list)');
    return { depth };
  },
};
