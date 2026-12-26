import { delay, newId } from '@cloudforge/core';
import type { Logger } from '@cloudforge/core';
import { enqueueOutbox } from '@cloudforge/db';
import type { OperationRow } from '@cloudforge/db';
import { seedEnvironment, seedGithubOrg } from '@cloudforge/test-utils';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { SCHEDULED_JOBS } from '../src/scheduler/registry.js';
import { createJobRunner, createScheduler, schedulerMetrics } from '../src/scheduler/runner.js';
import type { ScheduledJob } from '../src/scheduler/runner.js';
import { createHarness, until } from './helpers.js';

const h = await createHarness();
afterAll(() => h.close());
beforeEach(() => {
  h.resetQueue();
  h.clock.set(new Date());
});

type Call = { level: string; obj: unknown; msg: unknown };

/** A logger that records every call (the real one is silent in tests). */
function capturingLogger(): { logger: Logger; calls: Call[] } {
  const calls: Call[] = [];
  const record = (level: string) => (obj: unknown, msg?: unknown) => {
    calls.push({ level, obj, msg });
  };
  const logger = {
    trace: record('trace'),
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    fatal: record('fatal'),
    child: () => logger,
  } as unknown as Logger;
  return { logger, calls };
}

const depsFor = (workerId: string, over: Partial<typeof h.deps> = {}) => ({ ...h.deps, workerId, ...over });
const counting = (name: string, intervalMs = 40, runOnStart = true) => {
  const state = { runs: 0 };
  const job: ScheduledJob = {
    name,
    intervalMs,
    runOnStart,
    run: () => {
      state.runs += 1;
      return Promise.resolve({ runs: state.runs });
    },
  };
  return { state, job };
};

const backendsOf = (prefix: string) =>
  h.db.raw.query<{ pid: number; application_name: string }>(
    `SELECT pid, application_name FROM pg_stat_activity WHERE application_name LIKE $1`,
    [`${prefix}%`],
  );

describe('leader election', () => {
  it('exactly one of two schedulers leads, and only the leader runs jobs', async () => {
    const a = counting('job-a');
    const b = counting('job-b');
    const first = createScheduler(depsFor('w-excl-a'), [a.job]);
    const second = createScheduler(depsFor('w-excl-b'), [b.job]);
    await first.start();
    await second.start();
    try {
      expect([first.isLeader(), second.isLeader()].sort()).toEqual([false, true]);
      const [leader, follower] = first.isLeader() ? [a, b] : [b, a];
      await until(() => Promise.resolve(leader.state.runs >= 2));
      expect(follower.state.runs).toBe(0);
    } finally {
      await first.stop();
      await second.stop();
    }
  });

  it('failover: when the leader connection is killed with pg_terminate_backend the other instance leads', async () => {
    const a = counting('fo-a');
    const b = counting('fo-b');
    // First starts first and wins the lock. Its 60 s retry keeps it from taking the lock back after the kill,
    // so the standby (100 ms retry) is the one that has to take over.
    const first = createScheduler(
      depsFor('w-fo-a', { timing: { ...h.deps.timing, electionRetryMs: 60000 } }),
      [a.job],
    );
    const second = createScheduler(depsFor('w-fo-b'), [b.job]);
    await first.start();
    await second.start();
    try {
      expect(first.isLeader()).toBe(true);
      const [leader, standby, standbyJob, leaderName] = [first, second, b, 'w-fo-a'] as const;
      expect(standby.isLeader()).toBe(false);
      const held = (await backendsOf(`cf-scheduler-${leaderName}`))[0];
      expect(held).toBeDefined();
      await h.db.raw.query(`SELECT pg_terminate_backend($1)`, [held?.pid]);

      await until(() => Promise.resolve(standby.isLeader()), 5000);
      expect(leader.isLeader()).toBe(false); // the old leader noticed at once and now only waits
      await until(() => Promise.resolve(standbyJob.state.runs >= 1));
    } finally {
      await first.stop();
      await second.stop();
    }
  });

  it('stopping the leader hands over to the standby, and a stopped scheduler never leads again', async () => {
    const first = createScheduler(depsFor('w-st-a'), [counting('st-a').job]);
    const second = createScheduler(depsFor('w-st-b'), [counting('st-b').job]);
    await first.start();
    await second.start();
    const [leader, standby] = first.isLeader() ? [first, second] : [second, first];
    await leader.stop();
    try {
      await until(() => Promise.resolve(standby.isLeader()), 5000);
      await delay(250);
      expect(leader.isLeader()).toBe(false);
      expect((await backendsOf('cf-scheduler-w-st')).length).toBe(1);
    } finally {
      await standby.stop();
    }
    expect((await backendsOf('cf-scheduler-w-st')).length).toBe(0);
  });

  it('stops the jobs at once when leadership is lost, and runs them again after it re-elects', async () => {
    const job = counting('lost-job', 30);
    const sched = createScheduler(depsFor('w-lost', { timing: { ...h.deps.timing, electionRetryMs: 600 } }), [
      job.job,
    ]);
    await sched.start();
    try {
      await until(() => Promise.resolve(job.state.runs >= 2));
      const held = (await backendsOf('cf-scheduler-w-lost'))[0];
      await h.db.raw.query(`SELECT pg_terminate_backend($1)`, [held?.pid]);
      await until(() => Promise.resolve(!sched.isLeader()));
      const frozen = job.state.runs;
      await delay(300); // the next election is 600 ms away
      expect(job.state.runs).toBe(frozen);
      await until(() => Promise.resolve(sched.isLeader()), 5000);
      await until(() => Promise.resolve(job.state.runs > frozen));
    } finally {
      await sched.stop();
    }
  });

  it('start() resolves for a follower too, and logs never contain the connection URL', async () => {
    const { logger, calls } = capturingLogger();
    const first = createScheduler(depsFor('w-log-a', { logger }), [counting('log-a').job]);
    const second = createScheduler(depsFor('w-log-b', { logger }), [counting('log-b').job]);
    await first.start();
    await second.start();
    await first.stop();
    await second.stop();
    expect(JSON.stringify(calls)).not.toContain(h.td.url);
    expect(JSON.stringify(calls)).not.toContain('postgresql://');
  });
});

describe('job runner', () => {
  it('rejects duplicate job names', () => {
    const twin = counting('same').job;
    expect(() => createJobRunner(h.deps, [twin, { ...twin }])).toThrow(/Duplicate scheduled job name "same"/);
    expect(new Set(SCHEDULED_JOBS.map((j) => j.name)).size).toBe(SCHEDULED_JOBS.length);
  });

  it('the registry holds the twelve jobs registered so far with the documented intervals', () => {
    expect(SCHEDULED_JOBS.map((j) => [j.name, j.intervalMs])).toEqual([
      ['retry-dispatch', 15_000],
      ['lease-reaper', 30_000],
      ['approval-expiry', 60_000],
      ['plan-expiry', 300_000],
      ['consistency', 60_000],
      ['dlq-monitor', 300_000],
      ['outbox-lag', 30_000],
      ['retention', 3_600_000],
      ['ttl-expiry', 60_000],
      ['periodic-reconcile', 300_000],
      ['orphan-scan', 600_000],
      ['environment-gauge', 60_000],
    ]);
  });

  it('a throwing job is logged and counted and does not stop the other jobs', async () => {
    const { logger, calls } = capturingLogger();
    const good = counting('iso-good', 30);
    const bad: ScheduledJob = {
      name: 'iso-bad',
      intervalMs: 30,
      runOnStart: true,
      run: () => Promise.reject(new Error('boom')),
    };
    const runner = createJobRunner({ ...h.deps, logger }, [bad, good.job]);
    runner.startAll();
    try {
      await until(() =>
        Promise.resolve(good.state.runs >= 3 && (schedulerMetrics['iso-bad']?.failed ?? 0) >= 2),
      );
    } finally {
      runner.stopAll();
    }
    expect(calls.some((c) => c.level === 'error' && JSON.stringify(c.obj).includes('iso-bad'))).toBe(true);
  });

  it('a job never overlaps itself', async () => {
    let running = 0;
    let max = 0;
    let runs = 0;
    const slow: ScheduledJob = {
      name: 'overlap',
      intervalMs: 20,
      runOnStart: true,
      run: async () => {
        running += 1;
        runs += 1;
        max = Math.max(max, running);
        await delay(90);
        running -= 1;
        return {};
      },
    };
    const runner = createJobRunner(h.deps, [slow]);
    runner.startAll();
    await until(() => Promise.resolve(runs >= 2), 4000);
    runner.stopAll();
    await runner.settle();
    expect(max).toBe(1);
  });

  it('a timed-out job is logged as an error, counted, signalled, and not restarted until it settles', async () => {
    const { logger, calls } = capturingLogger();
    let runs = 0;
    let sawAbort = false;
    let release: () => void = () => undefined;
    const hang: ScheduledJob = {
      name: 'hang',
      intervalMs: 40,
      runOnStart: true,
      run: ({ signal }) =>
        new Promise((resolve) => {
          runs += 1;
          signal.addEventListener('abort', () => {
            sawAbort = true;
          });
          release = () => {
            resolve({});
          };
        }),
    };
    const runner = createJobRunner({ ...h.deps, logger }, [hang]);
    runner.startAll();
    try {
      await until(() => Promise.resolve((schedulerMetrics['hang']?.timeouts ?? 0) >= 1));
      await delay(150); // several ticks pass while the first run has not settled
      expect(runs).toBe(1);
      expect(sawAbort).toBe(true);
      expect(calls.some((c) => c.level === 'error' && JSON.stringify(c.obj).includes('hang'))).toBe(true);
      release();
      await until(() => Promise.resolve(runs >= 2)); // after it settled the next tick runs it again
    } finally {
      release();
      runner.stopAll();
    }
  });

  it('stopAll aborts the signal of a running job', async () => {
    let aborted = false;
    const job: ScheduledJob = {
      name: 'abortable',
      intervalMs: 5000,
      runOnStart: true,
      run: ({ signal }) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve({});
          });
        }),
    };
    const runner = createJobRunner(h.deps, [job]);
    runner.startAll();
    await delay(50);
    runner.stopAll();
    await runner.settle();
    expect(aborted).toBe(true);
  });

  it('runJobNow runs a job on a follower, throws for an unknown name and rethrows the job error', async () => {
    const ok = counting('now-ok');
    const failing: ScheduledJob = {
      name: 'now-bad',
      intervalMs: 1000,
      run: () => Promise.reject(new Error('nope')),
    };
    const sched = createScheduler(depsFor('w-now'), [ok.job, failing]);
    expect(sched.isLeader()).toBe(false);
    expect(await sched.runJobNow('now-ok')).toEqual({ runs: 1 });
    await expect(sched.runJobNow('now-bad')).rejects.toThrow('nope');
    await expect(sched.runJobNow('does-not-exist')).rejects.toThrow('Unknown scheduled job');
  });
});

describe('retry-dispatch', () => {
  const past = () => new Date(Date.now() - 30_000);
  const job = () => createScheduler(depsFor('w-retry'), SCHEDULED_JOBS);

  async function waiting(o: { status: OperationRow['status']; nextAttemptAt: Date | null }) {
    const s = await h.seedOperation({ type: 'prepare', status: o.status, attemptCount: 1 });
    await h.td.db.operation.update({
      where: { id: s.operationId },
      data: { nextAttemptAt: o.nextAttemptAt },
    });
    return s;
  }

  it('requeues due retry_wait operations only, each with one outbox row and an operation.queued event', async () => {
    const due = await waiting({ status: 'retry_wait', nextAttemptAt: past() });
    const future = await waiting({ status: 'retry_wait', nextAttemptAt: new Date(Date.now() + 600_000) });
    const queued = await waiting({ status: 'queued', nextAttemptAt: past() });
    const running = await waiting({ status: 'running', nextAttemptAt: past() });

    const result = await job().runJobNow('retry-dispatch');
    expect(result.requeued).toBeGreaterThanOrEqual(1);
    expect((await h.operation(due.operationId)).status).toBe('queued');
    expect(await h.outbox(due.operationId)).toHaveLength(1);
    expect(await h.events(due.operationId, 'operation.queued')).toHaveLength(1);
    expect((await h.environment(due.environmentId)).activeOperationId).toBe(due.operationId);

    expect((await h.operation(future.operationId)).status).toBe('retry_wait');
    expect((await h.operation(queued.operationId)).status).toBe('queued');
    expect((await h.operation(running.operationId)).status).toBe('running');
    for (const s of [future, queued, running]) expect(await h.outbox(s.operationId)).toHaveLength(0);
  });

  it('uses the injected clock to decide what is due', async () => {
    const later = await waiting({ status: 'retry_wait', nextAttemptAt: new Date(Date.now() + 120_000) });
    expect((await job().runJobNow('retry-dispatch')).requeued).toBe(0);
    h.clock.set(new Date(Date.now() + 121_000));
    expect((await job().runJobNow('retry-dispatch')).requeued).toBeGreaterThanOrEqual(1);
    expect((await h.operation(later.operationId)).status).toBe('queued');
  });

  it('takes at most 50 operations per run', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 52; i += 1) {
      ids.push((await waiting({ status: 'retry_wait', nextAttemptAt: past() })).operationId);
    }
    const first = await job().runJobNow('retry-dispatch');
    expect(first.requeued).toBe(50);
    const second = await job().runJobNow('retry-dispatch');
    expect(second.requeued).toBeGreaterThanOrEqual(2);
    expect(await h.td.db.operation.count({ where: { id: { in: ids }, status: 'retry_wait' } })).toBe(0);
  });
});

describe('the other jobs', () => {
  it('lease-reaper runs the reaper and reports its counters', async () => {
    const s = await h.seedOperation({ type: 'prepare', status: 'running', attemptCount: 1, maxAttempts: 3 });
    await h.td.db.operation.update({
      where: { id: s.operationId },
      data: {
        phase: 'build',
        fencingToken: 1n,
        leaseOwner: 'dead',
        leaseExpiresAt: new Date(Date.now() - 200_000),
      },
    });
    const result = await createScheduler(depsFor('w-reap'), SCHEDULED_JOBS).runJobNow('lease-reaper');
    expect(result).toMatchObject({ requeued: 1, unknown: 0, failed: 0, cancelled: 0 });
    expect((await h.operation(s.operationId)).status).toBe('queued');
  });

  it('consistency runs the checks and reports its counters', async () => {
    const s = await h.seedOperation({ status: 'queued' });
    await h.td.db
      .$executeRaw`UPDATE operations SET updated_at = now() - interval '6 minutes' WHERE id = ${s.operationId}::uuid`;
    const result = await createScheduler(depsFor('w-cons'), SCHEDULED_JOBS).runJobNow('consistency');
    expect(Object.keys(result).sort()).toEqual(['operationMutexRepairs', 'planMutexRepairs', 'requeued']);
    expect(result.requeued).toBeGreaterThanOrEqual(1);
    expect(await h.outbox(s.operationId)).toHaveLength(1);
  });

  it('dlq-monitor logs an error while the dead-letter queue is not empty and reports the depth', async () => {
    const { logger, calls } = capturingLogger();
    const full = { ...h.queue, dlqDepth: () => Promise.resolve(3) };
    const result = await createScheduler(depsFor('w-dlq', { logger, queue: full }), SCHEDULED_JOBS).runJobNow(
      'dlq-monitor',
    );
    expect(result).toEqual({ depth: 3 });
    expect(h.recorder.last('cf_dlq_depth')).toBe(3);
    expect(calls.filter((c) => c.level === 'error')).toHaveLength(1);

    calls.length = 0;
    const empty = { ...h.queue, dlqDepth: () => Promise.resolve(0) };
    expect(
      await createScheduler(depsFor('w-dlq2', { logger, queue: empty }), SCHEDULED_JOBS).runJobNow(
        'dlq-monitor',
      ),
    ).toEqual({ depth: 0 });
    expect(calls.filter((c) => c.level === 'error')).toHaveLength(0);
  });

  it('environment-gauge reports every status and target pair, with 0 for the empty ones', async () => {
    const org = await seedGithubOrg(h.td.db);
    await seedEnvironment(h.td.db, org, { refType: 'branch', refName: 'main', status: 'ready' });
    await seedEnvironment(h.td.db, org, { refType: 'branch', refName: 'main', status: 'pending' });
    h.recorder.clear();
    const result = await createScheduler(depsFor('w-env'), SCHEDULED_JOBS).runJobNow('environment-gauge');
    expect(result.environments).toBeGreaterThanOrEqual(2);
    const samples = h.recorder.samples.filter((s) => s.name === 'cf_environments');
    // 8 statuses (not `deleted`) times 3 target kinds.
    expect(samples).toHaveLength(24);
    expect(
      new Set(samples.map((s) => `${s.labels?.['status'] ?? ''}/${s.labels?.['target'] ?? ''}`)).size,
    ).toBe(24);
    expect(
      h.recorder.last('cf_environments', { status: 'ready', target: 'simulated' }),
    ).toBeGreaterThanOrEqual(1);
    expect(
      h.recorder.last('cf_environments', { status: 'pending', target: 'simulated' }),
    ).toBeGreaterThanOrEqual(1);
    expect(h.recorder.last('cf_environments', { status: 'ready', target: 'aws' })).toBe(0);
    expect(samples.some((s) => s.labels?.['status'] === 'deleted')).toBe(false);
  });

  it('outbox-lag sets the lag gauge from the oldest unpublished operation row', async () => {
    await h.td.db.outboxMessage.deleteMany();
    const orgId = newId();
    await h.db.withTransaction((tx) =>
      enqueueOutbox(tx, { organizationId: orgId, operationId: newId(), correlationId: newId() }),
    );
    await h.td.db
      .$executeRaw`UPDATE outbox_messages SET created_at = now() - interval '90 seconds' WHERE published_at IS NULL`;
    const result = await createScheduler(depsFor('w-lag'), SCHEDULED_JOBS).runJobNow('outbox-lag');
    expect(result.lagSeconds).toBeGreaterThanOrEqual(89);
    expect(h.recorder.last('cf_outbox_lag_seconds')).toBeGreaterThanOrEqual(89);
    await h.td.db.outboxMessage.deleteMany();
    expect(
      (await createScheduler(depsFor('w-lag2'), SCHEDULED_JOBS).runJobNow('outbox-lag')).lagSeconds,
    ).toBe(0);
  });
});
