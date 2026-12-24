import type { Logger } from '@cloudforge/core';
import { ADVISORY_LOCK_IDS, tryAcquireAdvisoryLock } from '@cloudforge/db';
import type { AdvisoryLock } from '@cloudforge/db';

export type LeaderElection = { start(): Promise<void>; stop(): Promise<void>; isLeader(): boolean };

/**
 * Scheduler leader election: the process that holds advisory lock 727001 on its dedicated connection is
 * the leader. Followers try again every `retryMs`. When the leader's connection is lost it stops
 * leading at once (`onLost`) and starts trying again, so the other instance can take over.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export function createLeaderElection(opts: {
  url: string;
  logger: Logger;
  retryMs: number;
  applicationName: string;
  /** The advisory lock to hold. Default: the scheduler's (727001). The dispatcher passes its own. */
  lockId?: number;
  /** The role name in log lines. Default `scheduler`. */
  name?: string;
  onElected(): void;
  onLost(): void;
}): LeaderElection {
  const lockId = opts.lockId ?? ADVISORY_LOCK_IDS.scheduler;
  const name = opts.name ?? 'scheduler';
  let leader = false;
  let stopped = false;
  // A function, so the compiler does not assume the flag stays the same across an await.
  const isStopped = (): boolean => stopped;
  let lock: AdvisoryLock | null = null;
  let timer: NodeJS.Timeout | undefined;

  function retrySoon(): void {
    if (stopped || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void attempt();
    }, opts.retryMs);
  }

  async function attempt(): Promise<void> {
    if (stopped || leader) return;
    let got: AdvisoryLock | null;
    try {
      got = await tryAcquireAdvisoryLock({
        url: opts.url,
        id: lockId,
        logger: opts.logger,
        applicationName: opts.applicationName,
      });
    } catch {
      opts.logger.warn(`${name} election failed; will try again`);
      retrySoon();
      return;
    }
    if (got === null) {
      retrySoon();
      return;
    }
    if (isStopped()) {
      await got.release();
      return;
    }
    lock = got;
    leader = true;
    opts.logger.info({ lockId }, `${name} leader elected`);
    opts.onElected();
    void got.lost.then(() => {
      if (lock !== got) return; // released on purpose
      lock = null;
      leader = false;
      opts.logger.warn(`${name} leadership lost`);
      opts.onLost();
      retrySoon();
    });
  }

  return {
    start: () => attempt(),
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      const held = lock;
      lock = null;
      leader = false;
      await held?.release();
    },
    isLeader: () => leader,
  };
}
