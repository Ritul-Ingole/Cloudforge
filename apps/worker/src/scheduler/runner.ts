import type { Logger } from '@cloudforge/core';
import { clearLeaderGauges } from '@cloudforge/observability';
import type { WorkerDeps } from '../deps.js';
import { createLeaderElection } from './leader.js';

export type JobContext = {
  deps: WorkerDeps;
  /** Aborted on timeout, leadership loss or stop. Long loops check it between batches. */
  signal: AbortSignal;
  /** The current time from the injected clock. */
  now: () => Date;
  logger: Logger;
};

export type ScheduledJob = {
  /** Unique. */
  name: string;
  intervalMs: number;
  /** Run once as soon as this process becomes leader. */
  runOnStart?: boolean;
  /** Returns counters for logs and metrics. */
  run(ctx: JobContext): Promise<Record<string, number>>;
};

/**
 * In-memory counters per job. OBSERVABILITY section 2 has no metric for scheduled-job outcomes, so these stay
 * in memory; failures and timeouts are also logged.
 */
export const schedulerMetrics: Record<string, { ok: number; failed: number; timeouts: number }> = {};

type State = {
  job: ScheduledJob;
  running: Promise<unknown> | null;
  controller: AbortController | null;
  timer: NodeJS.Timeout | undefined;
};

class JobTimeoutError extends Error {
  constructor(name: string, ms: number) {
    super(`Job ${name} timed out after ${String(ms)} ms.`);
    this.name = 'JobTimeoutError';
  }
}

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/**
 * Runs jobs on their intervals. A job never overlaps itself, its timeout is its interval, an error or
 * timeout is logged and counted, and one job failing never stops the others.
 */
export function createJobRunner(deps: WorkerDeps, jobs: ScheduledJob[]) {
  const names = new Set<string>();
  for (const job of jobs) {
    if (names.has(job.name)) throw new Error(`Duplicate scheduled job name "${job.name}".`);
    names.add(job.name);
  }
  const states = new Map<string, State>(
    jobs.map((job) => [job.name, { job, running: null, controller: null, timer: undefined }]),
  );
  const { logger } = deps;
  let active = false;

  function metricsOf(name: string) {
    return (schedulerMetrics[name] ??= { ok: 0, failed: 0, timeouts: 0 });
  }

  /** Runs one job now. Throws when it is already running, failed or timed out. */
  async function execute(state: State): Promise<Record<string, number>> {
    const { job } = state;
    if (state.running !== null) throw new Error(`Job ${job.name} is already running.`);
    const controller = new AbortController();
    state.controller = controller;
    const started = job.run({ deps, signal: controller.signal, now: () => deps.clock.now(), logger });
    const settled = started.then(
      () => undefined,
      () => undefined,
    );
    state.running = settled;
    void settled.then(() => {
      if (state.running === settled) {
        state.running = null;
        state.controller = null;
      }
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort(new JobTimeoutError(job.name, job.intervalMs));
        reject(new JobTimeoutError(job.name, job.intervalMs));
      }, job.intervalMs);
    });
    try {
      const counters = await Promise.race([started, timeout]);
      metricsOf(job.name).ok += 1;
      logger.debug({ job: job.name, counters }, 'scheduled job finished');
      return counters;
    } catch (err) {
      const m = metricsOf(job.name);
      if (err instanceof JobTimeoutError) {
        m.timeouts += 1;
        logger.error({ job: job.name, timeoutMs: job.intervalMs }, 'scheduled job timed out');
      } else {
        m.failed += 1;
        logger.error({ job: job.name }, 'scheduled job failed');
      }
      throw err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function schedule(state: State, delayMs: number): void {
    if (!active) return;
    state.timer = setTimeout(() => {
      schedule(state, state.job.intervalMs);
      if (state.running !== null) {
        logger.warn({ job: state.job.name }, 'scheduled job is still running; skipping this tick');
        return;
      }
      execute(state).catch(() => undefined); // already logged and counted
    }, delayMs);
  }

  return {
    /** Starts every timer (called when this process becomes leader). */
    startAll(): void {
      active = true;
      for (const state of states.values())
        schedule(state, state.job.runOnStart === true ? 0 : state.job.intervalMs);
    },
    /** Clears the timers and aborts running jobs (leadership lost or stop). Does not wait. */
    stopAll(): void {
      active = false;
      for (const state of states.values()) {
        if (state.timer !== undefined) clearTimeout(state.timer);
        state.timer = undefined;
        state.controller?.abort(new Error('The scheduler stopped.'));
      }
    },
    /** Waits for running jobs, each for at most its own timeout. */
    async settle(): Promise<void> {
      await Promise.all(
        [...states.values()].flatMap((state) =>
          state.running === null ? [] : [Promise.race([state.running, wait(state.job.intervalMs)])],
        ),
      );
    },
    run(name: string): Promise<Record<string, number>> {
      const state = states.get(name);
      if (state === undefined) return Promise.reject(new Error(`Unknown scheduled job "${name}".`));
      return execute(state);
    },
  };
}

export type Scheduler = {
  /** Resolves after the first attempt to become leader. */
  start(): Promise<void>;
  stop(): Promise<void>;
  isLeader(): boolean;
  /** Runs a job now, whether or not this process leads. Throws for an unknown name or the job's error. */
  runJobNow(name: string): Promise<Record<string, number>>;
};

/**
 * The `scheduler` role: elects one leader with advisory lock 727001 and runs `jobs` on it.
 *
 * @see docs/specs/QUEUE_AND_WORKER.md#10-scheduler-jobs
 */
export function createScheduler(deps: WorkerDeps, jobs: ScheduledJob[]): Scheduler {
  const runner = createJobRunner(deps, jobs);
  const election = createLeaderElection({
    url: deps.databaseUrl,
    logger: deps.logger,
    retryMs: deps.timing.electionRetryMs,
    applicationName: `cf-scheduler-${deps.workerId}`.slice(0, 63),
    onElected: () => {
      runner.startAll();
    },
    onLost: () => {
      runner.stopAll();
      // Only the leader reports these gauges; a process that lost leadership must stop exporting its old values.
      clearLeaderGauges();
    },
  });
  return {
    start: () => election.start(),
    async stop() {
      runner.stopAll();
      clearLeaderGauges();
      await election.stop();
      await runner.settle();
    },
    isLeader: () => election.isLeader(),
    runJobNow: (name) => runner.run(name),
  };
}
