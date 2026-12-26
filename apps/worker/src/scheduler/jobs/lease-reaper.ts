import { reapExpiredLeases } from '../../reaper/reaper.js';
import type { ScheduledJob } from '../runner.js';

export const leaseReaperJob: ScheduledJob = {
  name: 'lease-reaper',
  intervalMs: 30_000,
  run: ({ deps }) =>
    reapExpiredLeases({ db: deps.db, clock: deps.clock, logger: deps.logger, telemetry: deps.telemetry }),
};
