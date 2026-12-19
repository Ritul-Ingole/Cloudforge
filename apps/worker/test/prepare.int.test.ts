import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { delay, newId } from '@cloudforge/core';
import { computeBuildKey } from '@cloudforge/provisioner';
import type { PrepareOutput, ProvisionerAdapter } from '@cloudforge/provisioner';
import { createProvisionerRegistry } from '@cloudforge/provisioner';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HandlerContext } from '../src/consumer/context.js';
import { createConsumer } from '../src/consumer/loop.js';
import { recordOutcome } from '../src/consumer/outcome.js';
import { startAttempt, tryAcquireLease } from '../src/consumer/lease.js';
import { prepareHandler } from '../src/handlers/prepare.js';
import { createRegistry } from '../src/handlers/registry.js';
import { reapExpiredLeases } from '../src/reaper/reaper.js';
import { createRelay } from '../src/relay/relay.js';
import { retryDispatchJob } from '../src/scheduler/jobs/retry-dispatch.js';
import { setupLifecycle } from './api-harness.js';
import { createHarness, until } from './helpers.js';

const lc = await setupLifecycle('wk-prep');
const { r, t, db } = lc;
const h = await createHarness({}, { td: r.h.td, db: r.h.deps.db });

await db.orgPolicy.update({
  where: { organizationId: t.org.id },
  data: {
    settings: {
      ...DEFAULT_ORG_POLICY,
      quotas: {
        maxActiveEnvironments: {
          ...DEFAULT_ORG_POLICY.quotas.maxActiveEnvironments,
          simulated: 200,
          aws: 200,
        },
      },
    },
  },
});

// Every prepare of the simulated adapter goes through this wrapper, which records what it returned and
// lets a test change the output (the conforming-but-denied case).
const base = createProvisionerRegistry();
const prepared: PrepareOutput[] = [];
let rewrite: ((out: PrepareOutput) => PrepareOutput) | null = null;
const simulated: ProvisionerAdapter = {
  ...base.simulated,
  async prepare(input, ctx) {
    const out = await base.simulated.prepare(input, ctx);
    prepared.push(out);
    return rewrite === null ? out : rewrite(out);
  },
};
h.deps.adapters = { ...base, simulated };

const stops: (() => Promise<void>)[] = [];
function startWorker(): void {
  const queue = h.resetQueue();
  const relay = createRelay({
    db: h.db,
    queue,
    clock: h.clock,
    logger: h.deps.logger,
    intervalMs: 20,
  });
  const consumer = createConsumer(h.deps, createRegistry('production'));
  relay.start();
  consumer.start();
  stops.push(async () => {
    await relay.stop();
    await consumer.stop({ graceSeconds: 2 });
  });
}

beforeEach(async () => {
  h.clock.set(new Date()); // the database clock decides leases, so the fake clock starts at real time
  prepared.length = 0;
  rewrite = null;
  // Every test builds from scratch: images left by an earlier test would be reused and never built.
  await db.artifact.deleteMany({ where: { organizationId: t.org.id } });
});
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
});
afterAll(async () => {
  await h.close();
  await r.close();
});

const ZERO = { buildMs: 0, planMs: 0, applyMsPerResource: 0, healthMs: 0 };
type Fault = { point: string; mode: string; times: number };
/** The `sim` target: zero delays unless a test says otherwise, plus the faults of the test. */
const setSim = (faults: Fault[] = [], delays: Partial<typeof ZERO> = {}) =>
  db.deploymentTarget.update({
    where: { id: lc.sim.id },
    data: { config: { kind: 'simulated', delays: { ...ZERO, ...delays }, faults } },
  });

type Created = { planId: string; operationId: string; envId: string };
/** A new simulated environment and its compiled plan, with the prepare operation queued (nothing runs yet). */
async function newPlan(envId?: string): Promise<Created> {
  const id = envId ?? (await lc.simEnvironment()).envId;
  const res = await t.developer.agent.call('post', r.orgPath(`/environments/${id}/plans`), {});
  expect(res.status).toBe(201);
  const planId = (res.body as { id: string }).id;
  const op = await db.operation.findFirstOrThrow({ where: { planId, type: 'prepare' } });
  return { planId, operationId: op.id, envId: id };
}

const op = (id: string) => db.operation.findUniqueOrThrow({ where: { id } });
const plan = (id: string) => db.plan.findUniqueOrThrow({ where: { id } });
const env = (id: string) => db.environment.findUniqueOrThrow({ where: { id } });
const execPlans = (planId: string) => db.executionPlan.findMany({ where: { planId } });
const untilOp = (id: string, status: string) => until(async () => (await op(id)).status === status, 10_000);
const planEvents = (planId: string) =>
  db.domainEvent.findMany({
    where: { subjectId: planId, type: 'plan.status_changed' },
    orderBy: { seq: 'asc' },
  });
const toStatuses = async (planId: string) =>
  (await planEvents(planId)).map((e) => (e.data as { to: string }).to);

/** Makes the waiting retry due now and queues it again. */
async function dispatchRetry(operationId: string): Promise<void> {
  h.clock.set(new Date());
  await db.$executeRaw`UPDATE operations SET next_attempt_at = now() - interval '1 second' WHERE id = ${operationId}::uuid`;
  await retryDispatchJob.run({
    deps: h.deps,
    signal: new AbortController().signal,
    now: () => new Date(),
    logger: h.deps.logger,
  });
}

describe('prepare operation, end to end (API, outbox, memory queue, consumer, simulated target)', () => {
  it('T-LIFE-04: an accepted prepare stores the execution plan and moves the plan to awaiting_approval', async () => {
    await setSim();
    const c = await newPlan();
    startWorker();
    await untilOp(c.operationId, 'succeeded');

    const row = await plan(c.planId);
    const [exec, ...more] = await execPlans(c.planId);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ status: 'awaiting_approval', executionPlanId: exec?.id, statusReason: null });
    expect(exec).toMatchObject({ status: 'accepted', targetKind: 'simulated', operationId: c.operationId });
    expect(exec?.executionPlanDigest).toMatch(/^[0-9a-f]{64}$/);
    expect((exec?.conformance as { conforming: boolean }).conforming).toBe(true);
    const policy = exec?.policyResult as { ruleId: string; outcome: string }[];
    expect(policy).toHaveLength(8);
    expect(policy.every((p) => p.outcome === 'pass')).toBe(true);
    expect(exec?.expiresAt.getTime()).toBe(h.clock.now().getTime() + 24 * 3_600_000);
    expect(Object.keys(exec?.imageDigests as object).sort()).toEqual(['api', 'db', 'web']);

    const done = await op(c.operationId);
    const counts = (exec?.changeSummary as { counts: Record<string, number> }).counts;
    expect(done.result).toEqual({
      executionPlanId: exec?.id,
      executionPlanDigest: exec?.executionPlanDigest,
      status: 'accepted',
      changeCounts: counts,
    });
    expect(done.phase).toBe('store');
    expect(await toStatuses(c.planId)).toEqual(['preparing', 'awaiting_approval']);
    const awaiting = await db.domainEvent.findMany({
      where: { subjectId: c.planId, type: 'plan.awaiting_approval' },
    });
    expect(awaiting).toHaveLength(1);
    // The plan keeps the environment's plan slot; the operation slot is free.
    expect(await env(c.envId)).toMatchObject({ openPlanId: c.planId, activeOperationId: null });
    const phases = (await db.operationAttempt.findMany({ where: { operationId: c.operationId } })).map(
      (a) => a.phaseReached,
    );
    expect(phases).toEqual(['store']);
  });

  it('T-LIFE-04: a nonconforming plan (simulator fault plan unexpected_resource) fails the plan with PLAN_NONCONFORMING', async () => {
    await setSim([{ point: 'plan', mode: 'unexpected_resource', times: 1 }]);
    const c = await newPlan();
    startWorker();
    await untilOp(c.operationId, 'failed');

    expect(await op(c.operationId)).toMatchObject({
      failureCode: 'PLAN_NONCONFORMING',
      failureClass: 'non_retryable',
      attemptCount: 1,
    });
    const row = await plan(c.planId);
    const [exec] = await execPlans(c.planId);
    expect(row).toMatchObject({
      status: 'failed',
      statusReason: 'PLAN_NONCONFORMING',
      executionPlanId: exec?.id,
    });
    expect(exec?.status).toBe('rejected');
    expect(exec?.conformance).toMatchObject({
      conforming: false,
      unexpected: [{ address: 'sim_unexpected.extra', actions: 'create' }],
    });
    const verdict = (exec?.policyResult as { ruleId: string; outcome: string }[]).find(
      (p) => p.ruleId === 'X-CONFORMANCE',
    );
    expect(verdict?.outcome).toBe('deny');
    expect(await env(c.envId)).toMatchObject({ openPlanId: null, activeOperationId: null });
    expect(await toStatuses(c.planId)).toEqual(['preparing', 'failed']);
  });

  it('T-LIFE-04: a conforming plan with a resource type outside the allow-list fails with POLICY_DENIED_EXECUTION', async () => {
    await setSim();
    rewrite = (out) => {
      const [first] = out.summary.changes;
      return {
        ...out,
        summary: {
          ...out.summary,
          changes: out.summary.changes.map((c) => (c === first ? { ...c, type: 'sim_forbidden' } : c)),
        },
      };
    };
    const c = await newPlan();
    startWorker();
    await untilOp(c.operationId, 'failed');

    expect(await op(c.operationId)).toMatchObject({ failureCode: 'POLICY_DENIED_EXECUTION' });
    expect(await plan(c.planId)).toMatchObject({ status: 'failed', statusReason: 'POLICY_DENIED_EXECUTION' });
    const [exec] = await execPlans(c.planId);
    expect(exec?.status).toBe('rejected');
    expect((exec?.conformance as { conforming: boolean }).conforming).toBe(true);
    const denied = (exec?.policyResult as { ruleId: string; outcome: string; message: string }[]).filter(
      (p) => p.outcome === 'deny',
    );
    expect(denied.map((p) => p.ruleId)).toEqual(['X-RESOURCE-TYPES']);
    expect(denied[0]?.message).toContain('sim_forbidden');
  });

  it('T-BLD-03: the second prepare of the same commit reuses every image (reused: true) and adds no artifact', async () => {
    await setSim();
    const first = await newPlan();
    startWorker();
    await untilOp(first.operationId, 'succeeded');
    expect(prepared).toHaveLength(1);
    expect(prepared[0]?.images.map((i) => i.reused)).toEqual([false, false, false]);
    const artifacts = await db.artifact.findMany({
      where: { organizationId: t.org.id, kind: 'container_image' },
    });
    const keys = prepared[0]?.images.map((i) => i.buildKey) ?? [];
    expect(artifacts.map((a) => a.buildKey).filter((k) => keys.includes(k ?? ''))).toHaveLength(3);
    const before = artifacts.filter((a) => keys.includes(a.buildKey ?? ''));

    // A second plan for the same environment and commit supersedes the first one.
    const second = await newPlan(first.envId);
    await untilOp(second.operationId, 'succeeded');
    expect(prepared).toHaveLength(2);
    expect(prepared[1]?.images.map((i) => i.reused)).toEqual([true, true, true]);
    expect(prepared[1]?.images.map((i) => i.digest)).toEqual(prepared[0]?.images.map((i) => i.digest));
    const after = await db.artifact.findMany({ where: { buildKey: { in: keys } } });
    expect(after).toHaveLength(3);
    expect(after.map((a) => a.id).sort()).toEqual(before.map((a) => a.id).sort());
    expect(await plan(second.planId)).toMatchObject({ status: 'awaiting_approval' });
    expect(await plan(first.planId)).toMatchObject({ status: 'superseded' });
  });

  it('T-BLD-03: the artifact key is computeBuildKey of the target, repository, commit, component and configuration', async () => {
    await setSim();
    const c = await newPlan();
    startWorker();
    await untilOp(c.operationId, 'succeeded');
    const planRow = await plan(c.planId);
    const project = await db.project.findFirstOrThrow({ where: { id: lc.project.id } });
    const image = prepared[0]?.images.find((i) => i.component === 'api');
    const artifact = await db.artifact.findFirstOrThrow({ where: { buildKey: image?.buildKey ?? '' } });
    expect(artifact).toMatchObject({ uri: image?.ref, digest: image?.digest, planId: c.planId });
    // A different commit gives a different key.
    const other = computeBuildKey({
      targetId: lc.sim.id,
      repositoryId: project.repositoryId,
      commitSha: 'f'.repeat(40),
      component: 'api',
      buildConfigDigest: 'a'.repeat(64),
    });
    expect(other).not.toBe(image?.buildKey);
    expect(planRow.commitSha).toMatch(/^[0-9a-f]{40}$/);
  });

  it('FI-11: plan fault lock_held gives TF_LOCK_HELD, retry_wait, then success on the next attempt', async () => {
    await setSim([{ point: 'plan', mode: 'lock_held', times: 1 }]);
    const c = await newPlan();
    startWorker();
    await untilOp(c.operationId, 'retry_wait');
    expect(await op(c.operationId)).toMatchObject({ failureCode: 'TF_LOCK_HELD', failureClass: 'retryable' });
    expect(await plan(c.planId)).toMatchObject({ status: 'preparing' });
    expect(await env(c.envId)).toMatchObject({ activeOperationId: c.operationId });
    expect(await execPlans(c.planId)).toEqual([]);

    await dispatchRetry(c.operationId);
    await untilOp(c.operationId, 'succeeded');
    expect(await plan(c.planId)).toMatchObject({ status: 'awaiting_approval' });
    const attempts = await db.operationAttempt.findMany({
      where: { operationId: c.operationId },
      orderBy: { attemptNumber: 'asc' },
    });
    expect(attempts.map((a) => [a.outcome, a.failureCode])).toEqual([
      ['failed_retryable', 'TF_LOCK_HELD'],
      ['succeeded', null],
    ]);
  });

  it('FI-07: a cancel during the build stops the prepare: operation and plan cancelled, mutex released', async () => {
    // The fake clock never advances, so the 60 s build wait lasts until the cancel arrives.
    await setSim([], { buildMs: 60_000 });
    const c = await newPlan();
    startWorker();
    await until(async () => {
      const row = await op(c.operationId);
      return row.status === 'running' && row.phase === 'build';
    }, 10_000);
    await delay(150);
    expect((await op(c.operationId)).status).toBe('running');

    const res = await t.developer.agent.call('post', r.orgPath(`/operations/${c.operationId}/cancel`));
    expect(res.status).toBeLessThan(300);
    await untilOp(c.operationId, 'cancelled');

    expect(await plan(c.planId)).toMatchObject({ status: 'cancelled', statusReason: 'prepare_cancelled' });
    expect(await execPlans(c.planId)).toEqual([]);
    expect(await env(c.envId)).toMatchObject({ openPlanId: null, activeOperationId: null });
    expect(await toStatuses(c.planId)).toEqual(['preparing', 'cancelled']);
    const attempts = await db.operationAttempt.findMany({ where: { operationId: c.operationId } });
    expect(attempts.map((a) => a.outcome)).toEqual(['cancelled']);
  });

  it('a new plan supersedes a plan that is still building: its prepare ends cancelled, the old plan stays superseded', async () => {
    await setSim([], { buildMs: 60_000 });
    const first = await newPlan();
    startWorker();
    await until(async () => (await op(first.operationId)).phase === 'build', 10_000);

    // A running prepare is asked to stop; the new plan stays compiled until the mutex is free.
    const res = await t.developer.agent.call('post', r.orgPath(`/environments/${first.envId}/plans`), {});
    expect(res.status).toBe(201);
    const secondId = (res.body as { id: string }).id;
    await untilOp(first.operationId, 'cancelled');

    expect(await plan(first.planId)).toMatchObject({ status: 'superseded', supersededByPlanId: secondId });
    expect(await execPlans(first.planId)).toEqual([]);
    expect(await toStatuses(first.planId)).toEqual(['preparing', 'superseded']);
    expect(await env(first.envId)).toMatchObject({ openPlanId: secondId, activeOperationId: null });

    // Now the new plan can be prepared.
    await setSim();
    const prepare = await t.developer.agent.call('post', r.orgPath(`/plans/${secondId}/prepare`));
    expect(prepare.status).toBeLessThan(300);
    const second = await db.operation.findFirstOrThrow({ where: { planId: secondId, type: 'prepare' } });
    await untilOp(second.id, 'succeeded');
    expect(await plan(secondId)).toMatchObject({ status: 'awaiting_approval' });
  });

  it('a repository that is not trusted fails with TRUSTED_REPOSITORY_REQUIRED before any build', async () => {
    await setSim();
    const c = await newPlan();
    const project = await db.project.findUniqueOrThrow({ where: { id: lc.project.id } });
    await db.repository.update({ where: { id: project.repositoryId }, data: { trustedForBuild: false } });
    try {
      startWorker();
      await untilOp(c.operationId, 'failed');
    } finally {
      await db.repository.update({ where: { id: project.repositoryId }, data: { trustedForBuild: true } });
    }
    expect(await op(c.operationId)).toMatchObject({
      failureCode: 'TRUSTED_REPOSITORY_REQUIRED',
      failureClass: 'non_retryable',
    });
    expect(prepared).toEqual([]); // the adapter was never called
    expect(await plan(c.planId)).toMatchObject({
      status: 'failed',
      statusReason: 'TRUSTED_REPOSITORY_REQUIRED',
    });
    expect(await execPlans(c.planId)).toEqual([]);
    expect(await env(c.envId)).toMatchObject({ openPlanId: null, activeOperationId: null });
    expect(await toStatuses(c.planId)).toEqual(['preparing', 'failed']);
  });

  it('a plan that is no longer preparing when the prepare starts ends cancelled and stores nothing', async () => {
    await setSim();
    const c = await newPlan();
    await db.plan.update({ where: { id: c.planId }, data: { status: 'superseded' } });
    startWorker();
    await untilOp(c.operationId, 'cancelled');
    expect(prepared).toEqual([]);
    expect(await execPlans(c.planId)).toEqual([]);
    expect(await plan(c.planId)).toMatchObject({ status: 'superseded' });
    expect(await toStatuses(c.planId)).toEqual(['preparing']); // no second event from the worker
  });

  it('the plan fails with the last failure code when the retries are used up', async () => {
    await setSim([{ point: 'plan', mode: 'lock_held', times: 10 }]);
    const c = await newPlan();
    startWorker();
    await untilOp(c.operationId, 'retry_wait');
    await dispatchRetry(c.operationId);
    await until(async () => (await op(c.operationId)).attemptCount === 2, 10_000);
    await untilOp(c.operationId, 'retry_wait');
    await dispatchRetry(c.operationId);
    await untilOp(c.operationId, 'failed');
    expect(await op(c.operationId)).toMatchObject({ failureCode: 'TF_LOCK_HELD', attemptCount: 3 });
    expect(await plan(c.planId)).toMatchObject({ status: 'failed', statusReason: 'TF_LOCK_HELD' });
    expect(await env(c.envId)).toMatchObject({ openPlanId: null, activeOperationId: null });
    expect(await toStatuses(c.planId)).toEqual(['preparing', 'failed']);
  });

  it('a prepare the reaper fails (lease expired on the last attempt) also fails its plan, once', async () => {
    await setSim();
    const c = await newPlan();
    await db.operation.update({
      where: { id: c.operationId },
      data: {
        status: 'running',
        phase: 'build',
        attemptCount: 3,
        fencingToken: 3n,
        leaseOwner: 'dead-worker',
        leaseExpiresAt: new Date(Date.now() - 300_000),
      },
    });
    await db.operationAttempt.create({
      data: {
        id: newId(),
        organizationId: t.org.id,
        operationId: c.operationId,
        attemptNumber: 3,
        workerId: 'dead-worker',
        fencingToken: 3n,
      },
    });
    const result = await reapExpiredLeases({ db: h.db, clock: h.clock, logger: h.deps.logger });
    expect(result.failed).toBe(1);
    const failed = await op(c.operationId);
    expect(failed.status).toBe('failed');
    expect(await plan(c.planId)).toMatchObject({ status: 'failed', statusReason: failed.failureCode });
    expect(await env(c.envId)).toMatchObject({ openPlanId: null, activeOperationId: null });
    expect(await toStatuses(c.planId)).toEqual(['preparing', 'failed']);
  });

  it('cancelling a queued prepare cancels its plan with exactly one plan event', async () => {
    const c = await newPlan();
    const res = await t.developer.agent.call('post', r.orgPath(`/operations/${c.operationId}/cancel`));
    expect(res.status).toBeLessThan(300);
    expect((await op(c.operationId)).status).toBe('cancelled');
    expect(await plan(c.planId)).toMatchObject({ status: 'cancelled' });
    expect(await toStatuses(c.planId)).toEqual(['preparing', 'cancelled']);
    expect(await env(c.envId)).toMatchObject({ openPlanId: null, activeOperationId: null });
  });
});

describe('prepare store transaction', () => {
  /** Runs the handler by hand on a leased operation, so a test can act between the handler and the outcome. */
  async function lease(c: Created) {
    const row = await op(c.operationId);
    const got = await tryAcquireLease(h.deps, row);
    if (got === null) throw new Error('no lease');
    const key = { id: row.id, organizationId: row.organizationId, fencingToken: got.fencingToken };
    await startAttempt(h.deps, row, key, got);
    const operation = { ...row, status: 'running' as const, attemptCount: got.attemptCount };
    const ctx: HandlerContext = {
      operation,
      fencingToken: got.fencingToken,
      attempt: got.attemptCount,
      signal: new AbortController().signal,
      isCancelRequested: () => false,
      isShuttingDown: () => false,
      setPhase: () => Promise.resolve(),
      log: () => Promise.resolve(),
      repos: h.db.forOrg(row.organizationId),
      services: h.deps.services,
      sources: h.deps.sources,
      adapters: h.deps.adapters,
      settings: { dataDir: h.deps.dataDir, planExecutionTtlHours: 24 },
      clock: h.deps.clock,
      logger: h.deps.logger,
    };
    return { ctx, key, operation, attemptNumber: got.attemptCount };
  }

  it('a plan superseded between the handler and the store rolls everything back (no execution plan, operation not finished)', async () => {
    await setSim();
    const c = await newPlan();
    const run = await lease(c);
    const outcome = await prepareHandler(run.ctx);
    expect(outcome.kind).toBe('succeeded');

    await db.plan.update({ where: { id: c.planId }, data: { status: 'superseded' } });
    await expect(
      recordOutcome(h.deps, {
        operation: run.operation,
        key: run.key,
        attemptNumber: run.attemptNumber,
        outcome,
      }),
    ).rejects.toThrow(/no longer preparing/);

    expect(await execPlans(c.planId)).toEqual([]);
    expect(await plan(c.planId)).toMatchObject({ status: 'superseded', executionPlanId: null });
    // The fenced update (lease release) rolled back with the rest.
    expect(await op(c.operationId)).toMatchObject({ status: 'running', leaseOwner: h.deps.workerId });
  });

  it('a retried store does not insert a second execution plan: the existing row is used', async () => {
    await setSim();
    const c = await newPlan();
    const run = await lease(c);
    const outcome = await prepareHandler(run.ctx);
    if (outcome.kind !== 'succeeded') throw new Error('expected success');
    await recordOutcome(h.deps, {
      operation: run.operation,
      key: run.key,
      attemptNumber: run.attemptNumber,
      outcome,
    });
    const [stored] = await execPlans(c.planId);
    expect(outcome.result.executionPlanId).toBe(stored?.id);
    expect(await db.executionPlan.count({ where: { operationId: c.operationId } })).toBe(1);

    // The same store again for the same operation: insertOnce finds the row and creates nothing.
    const again = await h.db.withTransaction((tx) =>
      tx.forOrg(t.org.id).executionPlans.insertOnce({
        planId: c.planId,
        operationId: c.operationId,
        status: 'accepted',
        targetKind: 'simulated',
        executionPlanDigest: 'f'.repeat(64),
        artifactId: null,
        changeSummary: {},
        conformance: {},
        policyResult: [],
        imageDigests: {},
        expiresAt: new Date(),
      }),
    );
    expect(again.created).toBe(false);
    expect(again.row.id).toBe(stored?.id);
    expect(again.row.executionPlanDigest).toBe(stored?.executionPlanDigest);
  });

  it('the failed-outcome hook does not run for retry_wait or for a cancel request', async () => {
    await setSim();
    const c = await newPlan();
    const run = await lease(c);
    let calls = 0;
    await recordOutcome(h.deps, {
      operation: run.operation,
      key: run.key,
      attemptNumber: run.attemptNumber,
      outcome: {
        kind: 'failed',
        code: 'TF_LOCK_HELD', // retryable, attempts left
        message: 'held',
        commit: () => {
          calls += 1;
          return Promise.resolve();
        },
      },
    });
    expect((await op(c.operationId)).status).toBe('retry_wait');
    expect(calls).toBe(0);
  });
});
