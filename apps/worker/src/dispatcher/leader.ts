import { ADVISORY_LOCK_IDS } from '@cloudforge/db';
import { createLeaderElection } from '../scheduler/leader.js';
import { runDeliveries } from './deliver.js';
import type { DeliverDeps } from './deliver.js';
import { runFanout } from './fanout.js';

export type DispatcherTiming = {
  /** Between fan-out passes. EVENTS.md section 6: 2 s. */
  fanoutMs: number;
  /** Between delivery passes. */
  deliverMs: number;
  /** Between attempts to become the leader. */
  electionRetryMs: number;
};

export const DEFAULT_DISPATCHER_TIMING: DispatcherTiming = {
  fanoutMs: 2000,
  deliverMs: 1000,
  electionRetryMs: 15_000,
};

export type DispatcherDeps = DeliverDeps & {
  databaseUrl: string;
  workerId: string;
  timing?: DispatcherTiming;
};

export type Dispatcher = {
  start(): Promise<void>;
  /** Gives up leadership first (so a standby can take over), then waits for a running pass to finish. */
  stop(): Promise<void>;
  isLeader(): boolean;
  /** One fan-out pass and one delivery pass now, whether or not this process leads (tests). */
  tickOnce(): Promise<{ created: number; claimed: number }>;
};

/**
 * The `dispatcher` role: one process holds advisory lock 727002 and runs the fan-out and the delivery loop; the others
 * stand by. Losing the connection ends leadership at once and the loops stop.
 *
 * @see docs/specs/EVENTS.md#6-webhook-delivery
 */
export function createDispatcher(deps: DispatcherDeps): Dispatcher {
  const timing = deps.timing ?? DEFAULT_DISPATCHER_TIMING;
  const running = new Set<Promise<unknown>>();
  let fanoutTimer: NodeJS.Timeout | undefined;
  let deliverTimer: NodeJS.Timeout | undefined;
  let leading = false;

  /** Runs `pass` once at a time: a slow pass is not started again on top of itself. */
  function loop(name: string, everyMs: number, pass: () => Promise<unknown>): NodeJS.Timeout {
    let busy = false;
    return setInterval(() => {
      if (busy || !leading) return;
      busy = true;
      const work = pass()
        .catch(() => {
          deps.logger.warn({ pass: name }, 'webhook dispatcher pass failed');
        })
        .finally(() => {
          busy = false;
          running.delete(work);
        });
      running.add(work);
    }, everyMs);
  }

  function stopLoops(): void {
    leading = false;
    if (fanoutTimer !== undefined) clearInterval(fanoutTimer);
    if (deliverTimer !== undefined) clearInterval(deliverTimer);
    fanoutTimer = undefined;
    deliverTimer = undefined;
  }

  const election = createLeaderElection({
    url: deps.databaseUrl,
    logger: deps.logger,
    retryMs: timing.electionRetryMs,
    applicationName: `cf-dispatcher-${deps.workerId}`.slice(0, 63),
    lockId: ADVISORY_LOCK_IDS.dispatcher,
    name: 'dispatcher',
    onElected: () => {
      leading = true;
      fanoutTimer = loop('fanout', timing.fanoutMs, () => runFanout(deps));
      deliverTimer = loop('deliver', timing.deliverMs, () => runDeliveries(deps));
      fanoutTimer.unref();
      deliverTimer.unref();
    },
    onLost: stopLoops,
  });

  return {
    start: () => election.start(),
    async stop() {
      stopLoops();
      await election.stop();
      await Promise.allSettled([...running]);
    },
    isLeader: () => election.isLeader(),
    async tickOnce() {
      const fanned = await runFanout(deps);
      const delivered = await runDeliveries(deps);
      return { created: fanned.created, claimed: delivered.claimed };
    },
  };
}
