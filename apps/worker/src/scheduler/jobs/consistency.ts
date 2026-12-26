import { runConsistencyChecks } from '../../reaper/consistency.js';
import type { ScheduledJob } from '../runner.js';

export const consistencyJob: ScheduledJob = {
  name: 'consistency',
  intervalMs: 60_000,
  run: ({ deps }) =>
    runConsistencyChecks({
      db: deps.db,
      clock: deps.clock,
      logger: deps.logger,
      telemetry: deps.telemetry,
    }),
};
