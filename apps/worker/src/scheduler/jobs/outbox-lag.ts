import { outboxLagSeconds } from '@cloudforge/db';
import { relayMetrics } from '../../relay/metrics.js';
import type { ScheduledJob } from '../runner.js';

/** Age of the oldest unpublished operation row, as a gauge (metric only). */
export const outboxLagJob: ScheduledJob = {
  name: 'outbox-lag',
  intervalMs: 30_000,
  runOnStart: true,
  async run({ deps }) {
    const lag = await outboxLagSeconds(deps.db);
    relayMetrics.outboxLagSeconds = lag;
    return { lagSeconds: Math.round(lag) };
  },
};
