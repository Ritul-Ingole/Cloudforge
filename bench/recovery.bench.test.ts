// BM-007 recovery. Run: pnpm bench:lifecycle
// 20 runs of each failure-injection scenario, using the real consumer, reaper and reconcile code:
//   FI-02 worker kill: a worker takes a prepare operation and stops heartbeating (its handler never returns). The
//         kill instant is when the operation is running under that worker. The fake clock moves 121 s on, which
//         stands in for the real lease detection delay, so the reaper requeues the operation (fencing token 2), and
//         a healthy consumer finishes it. Measured: kill instant → operation `succeeded`. The 121 s detection wait
//         is not in the number.
//   FI-03 unknown apply outcome: the simulator reports an apply as unknown once, and the reconcile path has to
//         decide. Measured: the apply operation becomes `outcome_unknown` → the environment becomes `ready` (reconciled).
// Every run must reach the correct end state (AC-3). A run that does not is a failure and is kept in the output.
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { createProvisionerRegistry } from '@cloudforge/provisioner';
import type { ProvisionerAdapter } from '@cloudforge/provisioner';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConsumer } from '../apps/worker/src/consumer/loop.js';
import type { OperationHandler } from '../apps/worker/src/consumer/context.js';
import { createRegistry } from '../apps/worker/src/handlers/registry.js';
import { reapExpiredLeases } from '../apps/worker/src/reaper/reaper.js';
import { createRelay } from '../apps/worker/src/relay/relay.js';
import { setupLifecycle } from '../apps/worker/test/api-harness.js';
import { createHarness, until } from '../apps/worker/test/helpers.js';
import { codeVersion, fmt, machineInfo, say, summarize, utcDate, writeResult } from './lib.js';
import { performance } from 'node:perf_hooks';

const RUNS = 20;
const LEASE_DETECTION_MS = 121_000;

const lc = await setupLifecycle('bench-recovery');
const { r, t, db } = lc;
const h = await createHarness({}, { td: r.h.td, db: r.h.deps.db });

await db.orgPolicy.update({
  where: { organizationId: t.org.id },
  data: {
    settings: {
      ...DEFAULT_ORG_POLICY,
      quotas: { maxActiveEnvironments: { simulated: 500, local_docker: 500, aws: 500 } },
    },
  },
});

let applyCalls = 0;
const base = createProvisionerRegistry();
const simulated: ProvisionerAdapter = {
  ...base.simulated,
  async apply(input, ctx) {
    applyCalls += 1;
    return base.simulated.apply(input, ctx);
  },
};
h.deps.adapters = { ...base, simulated };

const stops: (() => Promise<void>)[] = [];
function startWorker(): void {
  const queue = h.resetQueue();
  const relay = createRelay({ db: h.db, queue, clock: h.clock, logger: h.deps.logger, intervalMs: 20 });
  const consumer = createConsumer(h.deps, createRegistry('production'));
  relay.start();
  consumer.start();
  stops.push(async () => {
    await relay.stop();
    await consumer.stop({ graceSeconds: 2 });
  });
}
const stopWorkers = async (): Promise<void> => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
};

const ZERO = { buildMs: 0, planMs: 0, applyMsPerResource: 0, healthMs: 0 };
type Fault = { point: string; mode: string; times: number; component?: string };
const setSim = (faults: Fault[] = []) =>
  db.deploymentTarget.update({
    where: { id: lc.sim.id },
    data: { config: { kind: 'simulated', delays: ZERO, faults } },
  });

beforeEach(async () => {
  h.clock.set(new Date());
  applyCalls = 0;
  await setSim();
  await db.artifact.deleteMany({ where: { organizationId: t.org.id } });
});
afterEach(stopWorkers);
afterAll(async () => {
  await stopWorkers();
  await h.close();
  await r.close();
});

const env = (id: string) => db.environment.findUniqueOrThrow({ where: { id } });
const plan = (id: string) => db.plan.findUniqueOrThrow({ where: { id } });
const applyOp = (planId: string) => db.operation.findFirstOrThrow({ where: { planId, type: 'apply' } });
const envPath = (id: string, rest = '') => r.orgPath(`/environments/${id}${rest}`);
const reap = () => reapExpiredLeases({ db: h.db, clock: h.clock, logger: h.deps.logger });

type Seed = { planId: string; envId: string; digest: string };

async function awaiting(): Promise<Seed> {
  const { envId } = await lc.simEnvironment();
  const res = await t.developer.agent.call('post', envPath(envId, '/plans'), {});
  expect(res.status).toBe(201);
  const planId = (res.body as { id: string }).id;
  startWorker();
  await until(async () => (await plan(planId)).status === 'awaiting_approval', 10_000);
  await stopWorkers();
  const exec = await db.executionPlan.findFirstOrThrow({ where: { planId } });
  return { planId, envId, digest: exec.executionPlanDigest };
}

async function approveQueued(s: Seed): Promise<void> {
  const res = await t.developer.agent.call('post', r.orgPath(`/plans/${s.planId}/approvals`), {
    executionPlanDigest: s.digest,
    acknowledgedCostUsdPerHour: '10',
    applyImmediately: true,
  });
  expect(res.status).toBe(201);
}

/** Polls `read` every 10 ms and returns the time (ms, performance.now) of the first true. */
async function firstTrueAt(read: () => Promise<boolean>, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await read()) return performance.now();
    if (Date.now() > deadline) throw new Error('timed out waiting for the state');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

type RunOutcome = { run: number; ok: boolean; ms: number; detail: string };

/** One FI-02 run: kill under the first worker, reap after the lease window, finish with a healthy consumer. */
async function fi02Run(run: number): Promise<RunOutcome> {
  h.clock.set(new Date());
  const s = await h.seedOperation({ type: 'prepare', maxAttempts: 3 });
  let started = false;
  let crashCalls = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const crashing: OperationHandler = async (ctx) => {
    crashCalls += 1;
    await ctx.setPhase('fetch_source');
    started = true;
    await gate; // the worker is killed: no heartbeat, no outcome
    return { kind: 'succeeded', result: {} };
  };
  const healthy: OperationHandler = () => Promise.resolve({ kind: 'succeeded', result: {} });

  const queue = h.resetQueue();
  await queue.send([{ id: 'm', body: h.messageBody(s) }]);
  // Concurrency 1: while its handler hangs, this consumer does not poll, so it cannot take the requeued message.
  const first = createConsumer(
    { ...h.deps, concurrency: 1, timing: { ...h.deps.timing, heartbeatMs: 3_600_000 } },
    { prepare: crashing },
  );
  first.start();
  await until(() => Promise.resolve(started));
  const killedAt = performance.now();

  h.clock.set(new Date(Date.now() + LEASE_DETECTION_MS));
  const reaped = await reap();
  const requeued = reaped.requeued === 1;

  // The reaper writes the requeue to the outbox; a relay publishes it, as in production.
  const relay = createRelay({ db: h.db, queue, clock: h.clock, logger: h.deps.logger, intervalMs: 20 });
  relay.start();
  const second = createConsumer(h.deps, { prepare: healthy });
  second.start();
  let endAt = Number.NaN;
  let status = '';
  try {
    endAt = await firstTrueAt(async () => {
      status = (await h.operation(s.operationId)).status;
      return status === 'succeeded' || status === 'failed';
    }, 10_000);
  } catch {
    // Recorded below as a failed run.
  }
  release();
  await first.stop({ graceSeconds: 1 });
  await second.stop({ graceSeconds: 2 });
  await relay.stop();
  // Read after both consumers have stopped: this is the final row, not the last value polled before release().
  const row = await h.operation(s.operationId);
  const finalStatus = row.status;
  const fencing = row.fencingToken;
  const attempts = await h.attempts(s.operationId);
  // The reap moves the token to 2; the healthy consumer's acquisition moves it to 3.
  // The hung handler ran exactly once; the requeued attempt is the only one that finished the operation.
  const ok = requeued && crashCalls === 1 && finalStatus === 'succeeded' && fencing === 3n;
  return {
    run,
    ok,
    ms: endAt - killedAt,
    detail: `requeued=${String(requeued)} polledStatus=${status || 'none'} finalStatus=${finalStatus} crashCalls=${String(crashCalls)} fencing=${String(fencing)} attemptCount=${String(row.attemptCount)} leaseOwner=${row.leaseOwner ?? 'none'} leaseExpiresAt=${row.leaseExpiresAt?.toISOString() ?? 'none'} clock=${h.clock.now().toISOString()} attempts=${attempts.map((a) => `${String(a.attemptNumber)}:${a.outcome}`).join(',')}`,
  };
}

/** One FI-03 run: an apply whose outcome is unknown once; reconciliation must leave the environment ready. */
async function fi03Run(run: number): Promise<RunOutcome> {
  h.clock.set(new Date());
  await setSim([{ point: 'apply', mode: 'unknown', times: 1 }]);
  applyCalls = 0;
  const s = await awaiting();
  await approveQueued(s);
  startWorker();
  let unknownAt = Number.NaN;
  let readyAt = Number.NaN;
  let ok: boolean;
  try {
    unknownAt = await firstTrueAt(async () => (await applyOp(s.planId)).status === 'outcome_unknown', 15_000);
    readyAt = await firstTrueAt(async () => (await env(s.envId)).status === 'ready', 15_000);
    ok = (await plan(s.planId)).status === 'applied' && applyCalls === 1;
  } catch {
    ok = false;
  }
  await stopWorkers();
  return { run, ok, ms: readyAt - unknownAt, detail: `applyCalls=${String(applyCalls)}` };
}

function describeRuns(label: string, outcomes: RunOutcome[]) {
  const passed = outcomes.filter((o) => o.ok);
  const latencies = passed.map((o) => o.ms);
  return {
    scenario: label,
    runs: outcomes.length,
    passed: passed.length,
    failed: outcomes.length - passed.length,
    latencyMs: summarize(latencies.length > 0 ? latencies : [Number.NaN]),
    outcomes,
  };
}

describe('BM-007 recovery', () => {
  it(`FI-02 and FI-03, ${String(RUNS)} runs each, reach the end state`, async () => {
    const fi02: RunOutcome[] = [];
    for (let i = 1; i <= RUNS; i += 1) fi02.push(await fi02Run(i));
    const fi03: RunOutcome[] = [];
    for (let i = 1; i <= RUNS; i += 1) fi03.push(await fi03Run(i));

    const a = describeRuns('FI-02 worker kill → reaped → succeeded', fi02);
    const b = describeRuns('FI-03 unknown apply → reconciled ready', fi03);
    say(
      `FI-02: ${String(a.passed)}/${String(a.runs)} passed, median ${fmt(a.latencyMs.median)} ms, p95 ${fmt(a.latencyMs.p95)} ms`,
    );
    say(
      `FI-03: ${String(b.passed)}/${String(b.runs)} passed, median ${fmt(b.latencyMs.median)} ms, p95 ${fmt(b.latencyMs.p95)} ms`,
    );
    const file = writeResult(`${utcDate()}-recovery.json`, {
      benchmark: 'BM-007',
      date: utcDate(),
      code: codeVersion(),
      machine: machineInfo(),
      method: `${String(RUNS)} runs per scenario; FI-02 detection window of 121 s replaced by a fake-clock move (not in the latency); latency from the kill instant or the unknown outcome, polled every 10 ms`,
      scenarios: [a, b],
    });
    say(`wrote ${file}`);
    expect(a.failed + b.failed).toBe(0);
  }, 1_200_000);
});
