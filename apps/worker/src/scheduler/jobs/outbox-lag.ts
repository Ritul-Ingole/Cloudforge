import { outboxLagSeconds } from '@cloudforge/db';
import type { ScheduledJob } from '../runner.js';

/** Age of the oldest unpublished operation row: `cf_outbox_lag_seconds`, reported by the scheduler leader only. */
export const outboxLagJob: ScheduledJob = {
  name: 'outbox-lag',
  intervalMs: 30_000,
  runOnStart: true,
  async run({ deps }) {
    const lag = await outboxLagSeconds(deps.db);
    deps.telemetry.record('cf_outbox_lag_seconds', lag);
    return { lagSeconds: Math.round(lag) };
  },
};
