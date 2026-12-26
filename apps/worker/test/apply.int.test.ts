import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { createSecretMaterializer } from '@cloudforge/application';
import { AdapterError, createProvisionerRegistry } from '@cloudforge/provisioner';
import type { ProvisionerAdapter } from '@cloudforge/provisioner';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConsumer } from '../src/consumer/loop.js';
import { createRegistry } from '../src/handlers/registry.js';
import { reapExpiredLeases } from '../src/reaper/reaper.js';
import { createRelay } from '../src/relay/relay.js';
import { setupLifecycle } from './api-harness.js';
import { TEST_SECRET_BOX, createHarness, until } from './helpers.js';

const lc = await setupLifecycle('wk-apply');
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

// Counts how often the simulator is asked to apply, to prove `provision` never repeats (FI-05).
const base = createProvisionerRegistry();
let applyCalls = 0;
const simulated: ProvisionerAdapter = {
  ...base.simulated,
  async apply(input, ctx) {
    applyCalls += 1;
    return base.simulated.apply(input, ctx);
  },
};
h.deps.adapters = { ...base, simulated };

// A logger that keeps every record, to look for secret values.
const logged: string[] = [];
const record = (obj: unknown, msg?: unknown): void => {
  logged.push(JSON.stringify([obj, msg]));
};
const capturing = {
  trace: record,
  debug: record,
  info: record,
  warn: record,
  error: record,
  fatal: record,
  child: () => capturing,
} as unknown as typeof h.deps.logger;
h.deps.logger = capturing;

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
const setSim = (faults: Fault[] = [], delays: Partial<typeof ZERO> = {}) =>
  db.deploymentTarget.update({
    where: { id: lc.sim.id },
    data: { config: { kind: 'simulated', delays: { ...ZERO, ...delays }, faults } },
  });

beforeEach(async () => {
  h.clock.set(new Date());
  applyCalls = 0;
  logged.length = 0;
  await setSim();
  await db.artifact.deleteMany({ where: { organizationId: t.org.id } });
});
afterEach(stopWorkers);
afterAll(async () => {
  await stopWorkers();
  await h.close();
  await r.close();
});

const op = (id: string) => db.operation.findUniqueOrThrow({ where: { id } });
const plan = (id: string) => db.plan.findUniqueOrThrow({ where: { id } });
const env = (id: string) => db.environment.findUniqueOrThrow({ where: { id } });
const approvalOf = (planId: string) => db.approval.findFirstOrThrow({ where: { planId } });
const applyOp = (planId: string) => db.operation.findFirstOrThrow({ where: { planId, type: 'apply' } });
const untilOp = (id: string, status: string) => until(async () => (await op(id)).status === status, 10_000);
const envEvents = (envId: string) =>
  db.domainEvent.findMany({ where: { environmentId: envId }, orderBy: { seq: 'asc' } });

type Seed = { planId: string; envId: string; digest: string };

/** A new environment whose plan was prepared by the real prepare handler and awaits approval. */
async function awaiting(envId?: string): Promise<Seed> {
  const id = envId ?? (await lc.simEnvironment()).envId;
  const res = await t.developer.agent.call('post', r.orgPath(`/environments/${id}/plans`), {});
  expect(res.status).toBe(201);
  const planId = (res.body as { id: string }).id;
  startWorker();
  await until(async () => (await plan(planId)).status === 'awaiting_approval', 10_000);
  await stopWorkers();
  const exec = await db.executionPlan.findFirstOrThrow({ where: { planId } });
  return { planId, envId: id, digest: exec.executionPlanDigest };
}

const approve = (s: Seed, extra: Record<string, unknown> = {}, agent = t.developer.agent) =>
  agent.call('post', r.orgPath(`/plans/${s.planId}/approvals`), {
    executionPlanDigest: s.digest,
    acknowledgedCostUsdPerHour: '10',
    applyImmediately: true,
    ...extra,
  });

/** Approves with the apply queued, without a worker running. */
async function approved(s?: Seed, extra: Record<string, unknown> = {}) {
  const seed = s ?? (await awaiting());
  const res = await approve(seed, extra);
  expect(res.status).toBe(201);
  return { ...seed, operationId: (await applyOp(seed.planId)).id };
}

/** Runs the apply to a terminal status and returns it. */
async function runApply(s: Seed & { operationId: string }, status = 'succeeded') {
  startWorker();
  await untilOp(s.operationId, status);
  await stopWorkers();
  return op(s.operationId);
}

/**
 * Like runApply, but the relay publishes the outbox once, before the consumer starts, and never again.
 * Only the messages written so far (the apply) reach the queue. A destroy that a cancel queues later
 * stays in the outbox, so it cannot finish while the test reads the rows.
 */
async function runApplyWithoutRelay(s: Seed & { operationId: string }, status = 'succeeded') {
  const queue = h.resetQueue();
  const relay = createRelay({ db: h.db, queue, clock: h.clock, logger: h.deps.logger, intervalMs: 20 });
  await relay.tickOnce();
  const consumer = createConsumer(h.deps, createRegistry('production'));
  consumer.start();
  stops.push(async () => {
    await consumer.stop({ graceSeconds: 2 });
  });
  await untilOp(s.operationId, status);
  await stopWorkers();
  return op(s.operationId);
}

describe('apply: the happy path', () => {
  it('T-LIFE-09 makes the environment ready with endpoints and resources, events in order', async () => {
    const s = await approved();
    const done = await runApply(s);
    expect(done.status).toBe('succeeded');
    expect(done.result).toMatchObject({ environmentId: s.envId });
    const result = done.result as { endpoints: { component: string; url: string }[]; resourceCount: number };
    expect(result.endpoints.length).toBeGreaterThan(0);
    expect(result.resourceCount).toBeGreaterThan(0);

    const e = await env(s.envId);
    expect(e).toMatchObject({
      status: 'ready',
      lastAppliedPlanId: s.planId,
      activeOperationId: null,
      openPlanId: null,
    });
    expect(e.currentCommitSha).toBe((await plan(s.planId)).commitSha);
    expect(e.endpoints).toEqual(result.endpoints);
    expect(await plan(s.planId)).toMatchObject({ status: 'applied' });
    expect(await approvalOf(s.planId)).toMatchObject({
      status: 'consumed',
      consumedByOperationId: s.operationId,
    });

    const resources = await db.resource.findMany({ where: { environmentId: s.envId } });
    expect(resources).toHaveLength(result.resourceCount);
    expect(resources.every((x) => x.status === 'present' && x.address.length > 0)).toBe(true);
    expect(resources.some((x) => x.component !== null)).toBe(true);

    const events = await envEvents(s.envId);
    const types = events.map((x) => x.type);
    const readyAt = types.indexOf('environment.ready');
    expect(readyAt).toBeGreaterThan(0);
    expect(types.filter((x) => x === 'environment.ready')).toHaveLength(1);
    expect(types[readyAt - 1]).toBe('environment.status_changed');
    expect((events[readyAt - 1]?.data as { to: string }).to).toBe('ready');
    const toStatuses = events
      .filter((x) => x.type === 'environment.status_changed')
      .map((x) => (x.data as { to: string }).to);
    expect(toStatuses).toEqual(['provisioning', 'ready']);
    expect(applyCalls).toBe(1);
  });

  it('T-LIFE-09 a second apply of the same environment updates it and marks vanished resources absent', async () => {
    const first = await approved();
    await runApply(first);
    const stale = await db.resource.findFirstOrThrow({ where: { environmentId: first.envId } });
    await db.resource.update({
      where: { id: stale.id },
      data: { address: 'sim_vanished.old', providerId: 'sim-old' },
    });

    const second = await approved(await awaiting(first.envId));
    const done = await runApply(second);
    expect(done.status).toBe('succeeded');
    expect(await env(first.envId)).toMatchObject({ status: 'ready', lastAppliedPlanId: second.planId });
    const resources = await db.resource.findMany({ where: { environmentId: first.envId } });
    expect(resources.find((x) => x.address === 'sim_vanished.old')?.status).toBe('absent');
    expect(resources.filter((x) => x.status === 'present').length).toBeGreaterThan(0);
    const statuses = (await envEvents(first.envId))
      .filter((x) => x.type === 'environment.status_changed')
      .map((x) => (x.data as { to: string }).to);
    expect(statuses).toEqual(['provisioning', 'ready', 'updating', 'ready']);
  });

  it('applies through the applyPlan endpoint when the approval was made without applyImmediately', async () => {
    const s = await awaiting();
    expect((await approve(s, { applyImmediately: false })).status).toBe(201);
    const approval = await approvalOf(s.planId);
    const res = await t.developer.agent.call('post', r.orgPath(`/plans/${s.planId}/apply`), {
      approvalId: approval.id,
    });
    expect(res.status).toBe(202);
    const operationId = (res.body as { operation: { id: string; type: string } }).operation.id;
    const done = await runApply({ ...s, operationId });
    expect(done.status).toBe('succeeded');
    expect(await env(s.envId)).toMatchObject({ status: 'ready' });
  });
});

describe('apply: failures', () => {
  it('T-LIFE-09 a failing health check ends HEALTH_CHECK_FAILED: environment failed, plan failed, resources stored', async () => {
    await setSim([{ point: 'health', mode: 'fail', times: 5 }]);
    const s = await approved();
    const done = await runApply(s, 'failed');
    expect(done).toMatchObject({ status: 'failed', failureCode: 'HEALTH_CHECK_FAILED' });
    expect(await env(s.envId)).toMatchObject({ status: 'failed', activeOperationId: null, openPlanId: null });
    expect(await plan(s.planId)).toMatchObject({ status: 'failed', statusReason: 'HEALTH_CHECK_FAILED' });
    expect(
      (await db.resource.findMany({ where: { environmentId: s.envId, status: 'present' } })).length,
    ).toBeGreaterThan(0);
    const failedEvents = (await envEvents(s.envId)).filter((x) => x.type === 'environment.failed');
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]?.data).toMatchObject({
      failureCode: 'HEALTH_CHECK_FAILED',
      operationId: s.operationId,
    });
    expect(applyCalls).toBe(1);
  });

  it('a definite apply failure (TF_APPLY_FAILED, partial) stores what exists and fails the entities once', async () => {
    await setSim([{ point: 'apply', mode: 'partial', times: 1 }]);
    const s = await approved();
    const done = await runApply(s, 'failed');
    expect(done).toMatchObject({ status: 'failed', failureCode: 'TF_APPLY_FAILED' });
    expect(await env(s.envId)).toMatchObject({ status: 'failed' });
    expect(await plan(s.planId)).toMatchObject({ status: 'failed', statusReason: 'TF_APPLY_FAILED' });
    expect(
      (await db.resource.findMany({ where: { environmentId: s.envId, status: 'present' } })).length,
    ).toBeGreaterThan(0);
    expect((await envEvents(s.envId)).filter((x) => x.type === 'environment.failed')).toHaveLength(1);
    expect(applyCalls).toBe(1);
  });

  it('a crash during apply gives outcome_unknown and leaves the plan and environment for reconcile', async () => {
    await setSim([{ point: 'apply', mode: 'unknown', times: 1 }]);
    const s = await approved();
    const done = await runApply(s, 'outcome_unknown');
    expect(done.failureCode).toBe('TF_OUTCOME_UNKNOWN');
    expect(await plan(s.planId)).toMatchObject({ status: 'applying' });
    expect(await env(s.envId)).toMatchObject({ status: 'provisioning' });
    expect((await envEvents(s.envId)).filter((x) => x.type === 'environment.failed')).toHaveLength(0);
  });

  it('a cancel during verify_health fails the plan with CANCELLED and the environment', async () => {
    await setSim([], { healthMs: 8000 });
    const s = await approved();
    startWorker();
    await until(async () => (await op(s.operationId)).phase === 'verify_health', 10_000);
    const res = await t.developer.agent.call('post', r.orgPath(`/operations/${s.operationId}/cancel`));
    expect(res.status).toBeLessThan(300);
    await untilOp(s.operationId, 'cancelled');
    await stopWorkers();
    expect(await plan(s.planId)).toMatchObject({ status: 'failed', statusReason: 'CANCELLED' });
    expect(await env(s.envId)).toMatchObject({ status: 'failed', activeOperationId: null });
    const failedEvents = (await envEvents(s.envId)).filter((x) => x.type === 'environment.failed');
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]?.data).toMatchObject({ failureCode: 'CANCELLED' });
    expect(applyCalls).toBe(1);
  });

  it('an apply failed by the reaper (lease lost in verify_health) fails the plan and the environment', async () => {
    const s = await approved();
    // The state an apply that died in verify_health leaves behind.
    await db.$transaction([
      db.approval.update({
        where: { id: (await approvalOf(s.planId)).id },
        data: { status: 'consumed', consumedAt: new Date(), consumedByOperationId: s.operationId },
      }),
      db.plan.update({ where: { id: s.planId }, data: { status: 'applying' } }),
      db.environment.update({ where: { id: s.envId }, data: { status: 'provisioning' } }),
      db.operation.update({
        where: { id: s.operationId },
        data: {
          status: 'running',
          phase: 'verify_health',
          attemptCount: 3,
          maxAttempts: 3,
          fencingToken: 1n,
          leaseOwner: 'dead-worker',
          leaseExpiresAt: new Date(Date.now() - 300_000),
          startedAt: new Date(Date.now() - 400_000),
        },
      }),
    ]);
    const result = await reapExpiredLeases({ db: h.db, clock: h.clock, logger: h.deps.logger });
    expect(result.failed).toBe(1);
    const failed = await op(s.operationId);
    expect(failed.status).toBe('failed');
    expect(await plan(s.planId)).toMatchObject({ status: 'failed', statusReason: failed.failureCode });
    expect(await env(s.envId)).toMatchObject({ status: 'failed', activeOperationId: null });
    expect((await envEvents(s.envId)).filter((x) => x.type === 'environment.failed')).toHaveLength(1);
  });
});

describe('apply: verify_approval at execution', () => {
  it('T-LIFE-07 FI-10 an approval that expires before the worker starts fails the operation and returns the plan to awaiting_approval', async () => {
    const s = await approved();
    // Time passes between the click and the worker: the worker's clock is two hours ahead of the approval.
    h.clock.set(new Date(Date.now() + 2 * 3_600_000));
    const done = await runApply(s, 'failed');
    expect(done).toMatchObject({ status: 'failed', failureCode: 'APPROVAL_INVALID_AT_EXECUTION' });
    expect((await approvalOf(s.planId)).status).toBe('expired');
    expect(await plan(s.planId)).toMatchObject({ status: 'awaiting_approval' });
    expect(await env(s.envId)).toMatchObject({
      status: 'pending',
      activeOperationId: null,
      openPlanId: s.planId,
    });
    expect(applyCalls).toBe(0);
    expect(await db.resource.count({ where: { environmentId: s.envId } })).toBe(0);
    // The plan can be approved again.
    expect((await approve(s)).status).toBe(201);
  });

  it('T-LIFE-07 FI-10 when the execution plan is stale too, more than expiry failed: the approval is invalidated and the plan expires', async () => {
    const s = await approved();
    h.clock.set(new Date(Date.now() + 30 * 3_600_000));
    const done = await runApply(s, 'failed');
    expect(done.failureCode).toBe('APPROVAL_INVALID_AT_EXECUTION');
    expect((await approvalOf(s.planId)).status).toBe('invalidated');
    expect(await plan(s.planId)).toMatchObject({ status: 'expired', statusReason: 'approval_expired' });
    expect((await env(s.envId)).openPlanId).toBeNull();
  });

  it('a target configuration changed after approval invalidates the approval and expires the plan', async () => {
    const s = await approved();
    await db.deploymentTarget.update({
      where: { id: lc.sim.id },
      data: { configVersion: { increment: 1 } },
    });
    const done = await runApply(s, 'failed');
    expect(done.failureCode).toBe('APPROVAL_INVALID_AT_EXECUTION');
    expect(done.failureMessage).toContain('target_config_changed');
    expect(await approvalOf(s.planId)).toMatchObject({ status: 'invalidated' });
    expect(await plan(s.planId)).toMatchObject({ status: 'expired', statusReason: 'target_config_changed' });
    expect(applyCalls).toBe(0);
    expect(await env(s.envId)).toMatchObject({ status: 'pending', activeOperationId: null });
  });

  it('an approver demoted to viewer after approving makes the approval invalid', async () => {
    const s = await approved(undefined, {});
    const member = await db.membership.findFirstOrThrow({
      where: { userId: t.developer.id, organizationId: t.org.id },
    });
    await db.membership.update({
      where: { organizationId_userId: { organizationId: t.org.id, userId: t.developer.id } },
      data: { role: 'viewer' },
    });
    try {
      const done = await runApply(s, 'failed');
      expect(done.failureMessage).toContain('approver_not_allowed');
      expect(await approvalOf(s.planId)).toMatchObject({ status: 'invalidated' });
      expect(await plan(s.planId)).toMatchObject({ status: 'expired', statusReason: 'approver_not_allowed' });
      expect(applyCalls).toBe(0);
    } finally {
      await db.membership.update({
        where: { organizationId_userId: { organizationId: t.org.id, userId: t.developer.id } },
        data: { role: member.role },
      });
    }
  });

  it('an API key approver that was revoked after approving makes the approval invalid', async () => {
    const s = await awaiting();
    const secret = await t.apiKeySecret();
    const server = createServer(r.h.app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    let status: number;
    try {
      const port = (server.address() as AddressInfo).port;
      const res = await fetch(
        `http://127.0.0.1:${String(port)}${r.orgPath(`/plans/${s.planId}/approvals`)}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ executionPlanDigest: s.digest, acknowledgedCostUsdPerHour: '10' }),
        },
      );
      status = res.status;
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(status).toBe(201);
    const key = await db.apiKey.findFirstOrThrow({
      where: { organizationId: t.org.id },
      orderBy: { createdAt: 'desc' },
    });
    await db.apiKey.update({ where: { id: key.id }, data: { revokedAt: new Date() } });
    const done = await runApply({ ...s, operationId: (await applyOp(s.planId)).id }, 'failed');
    expect(done.failureMessage).toContain('approver_not_allowed');
    expect(await approvalOf(s.planId)).toMatchObject({ status: 'invalidated' });
  });

  it('a binding changed in the database (cost ceiling edited) is caught by recomputing the binding', async () => {
    const s = await approved();
    const a = await approvalOf(s.planId);
    await db.approval.update({ where: { id: a.id }, data: { costCeilingUsdPerHour: '99' } });
    const done = await runApply(s, 'failed');
    expect(done.failureMessage).toContain('binding_changed');
    expect(applyCalls).toBe(0);
  });

  it('a plan with no usable approval fails with APPROVAL_INVALID_AT_EXECUTION', async () => {
    const s = await approved();
    const a = await approvalOf(s.planId);
    await db.approval.update({ where: { id: a.id }, data: { status: 'revoked', revokedAt: new Date() } });
    const done = await runApply(s, 'failed');
    expect(done.failureMessage).toContain('approval_not_found');
    expect(applyCalls).toBe(0);
  });

  it('more than one active approval is an invariant violation, not a pick-the-latest case', async () => {
    const s = await approved();
    const a = await approvalOf(s.planId);
    await db.approval.create({
      data: { ...a, id: newId(), createdAt: new Date(), binding: a.binding ?? {} },
    });
    startWorker();
    await until(async () => (await op(s.operationId)).status !== 'queued', 10_000);
    await until(async () => ['failed', 'retry_wait'].includes((await op(s.operationId)).status), 10_000);
    await stopWorkers();
    expect(applyCalls).toBe(0);
    expect((await plan(s.planId)).status).toBe('approved');
    expect(logged.some((line) => line.includes('more than one active approval'))).toBe(true);
  });

  it('an approval already consumed by this operation is accepted on a restart before provision', async () => {
    const s = await approved();
    await db.$transaction([
      db.approval.update({
        where: { id: (await approvalOf(s.planId)).id },
        data: { status: 'consumed', consumedAt: new Date(), consumedByOperationId: s.operationId },
      }),
      db.plan.update({ where: { id: s.planId }, data: { status: 'applying' } }),
      db.environment.update({ where: { id: s.envId }, data: { status: 'provisioning' } }),
    ]);
    const done = await runApply(s);
    expect(done.status).toBe('succeeded');
    expect(await env(s.envId)).toMatchObject({ status: 'ready' });
    expect(applyCalls).toBe(1);
  });

  it('an environment over its quota when the worker starts fails the approval', async () => {
    const s = await approved();
    const row = await db.orgPolicy.findUniqueOrThrow({ where: { organizationId: t.org.id } });
    const settings = row.settings as { quotas: { maxActiveEnvironments: Record<string, number> } };
    const limit = settings.quotas.maxActiveEnvironments['simulated'] ?? 0;
    // Only the quota check may fail, so the version stays the same.
    await db.orgPolicy.update({
      where: { organizationId: t.org.id },
      data: {
        settings: {
          ...settings,
          quotas: { maxActiveEnvironments: { ...settings.quotas.maxActiveEnvironments, simulated: 1 } },
        },
      },
    });
    try {
      const done = await runApply(s, 'failed');
      expect(done.failureMessage).toContain('quota_exceeded');
    } finally {
      await db.orgPolicy.update({
        where: { organizationId: t.org.id },
        data: {
          settings: {
            ...settings,
            quotas: { maxActiveEnvironments: { ...settings.quotas.maxActiveEnvironments, simulated: limit } },
          },
        },
      });
    }
  });
});

describe('apply: a delete intent', () => {
  it('on a never-applied pending environment: cancelled before provision, plan superseded, environment deleted, no destroy', async () => {
    const s = await approved();
    await db.environment.update({
      where: { id: s.envId },
      data: { deleteRequestedAt: new Date(), deleteRequestedBy: 'user:test', deleteReason: 'manual' },
    });
    const done = await runApply(s, 'cancelled');
    expect(done.status).toBe('cancelled');
    expect(await plan(s.planId)).toMatchObject({ status: 'superseded', statusReason: 'delete_requested' });
    expect((await approvalOf(s.planId)).status).toBe('invalidated');
    expect(await env(s.envId)).toMatchObject({ status: 'deleted', activeOperationId: null });
    expect(await db.operation.count({ where: { environmentId: s.envId, type: 'destroy' } })).toBe(0);
    expect(applyCalls).toBe(0);
  });

  it('on an environment that was applied before: cancelled before provision and a destroy operation is queued', async () => {
    const first = await approved();
    await runApply(first);
    const second = await approved(await awaiting(first.envId));
    await db.environment.update({
      where: { id: first.envId },
      data: { deleteRequestedAt: new Date(), deleteRequestedBy: 'user:test', deleteReason: 'manual' },
    });
    applyCalls = 0;
    const done = await runApplyWithoutRelay(second, 'cancelled');
    expect(done.status).toBe('cancelled');
    expect(await plan(second.planId)).toMatchObject({ status: 'superseded' });
    expect((await approvalOf(second.planId)).status).toBe('invalidated');
    const e = await env(first.envId);
    expect(e.status).toBe('deleting');
    const destroy = await db.operation.findFirstOrThrow({
      where: { environmentId: first.envId, type: 'destroy' },
    });
    expect(destroy.status).toBe('queued');
    expect(e.activeOperationId).toBe(destroy.id);
    expect(applyCalls).toBe(0);
  });
});

describe('apply: resume rule', () => {
  it('FI-05 a failing finalize rolls back, the retry resumes at verify_health, provision runs once and the environment ends ready once', async () => {
    const s = await approved();
    const transitions = h.deps.services.transitions;
    const realEnvironment = transitions.environment.bind(transitions);
    let thrown = 0;
    transitions.environment = (tx, e) => {
      if (e.to === 'ready' && thrown === 0) {
        thrown += 1;
        return Promise.reject(new Error('injected database error in finalize'));
      }
      return realEnvironment(tx, e);
    };
    try {
      startWorker();
      await until(() => Promise.resolve(thrown === 1), 10_000);
      await stopWorkers();
      // The outcome rolled back: the operation still runs, nothing is finalized.
      expect((await op(s.operationId)).status).toBe('running');
      expect(await plan(s.planId)).toMatchObject({ status: 'applying' });
      expect(await env(s.envId)).toMatchObject({ status: 'provisioning' });
      expect((await envEvents(s.envId)).filter((x) => x.type === 'environment.ready')).toHaveLength(0);

      // The lease runs out; the reaper requeues the operation (finalize is a safe phase).
      await db.operation.update({
        where: { id: s.operationId },
        data: { leaseExpiresAt: new Date(Date.now() - 300_000) },
      });
      h.clock.set(new Date());
      const reaped = await reapExpiredLeases({ db: h.db, clock: h.clock, logger: h.deps.logger });
      expect(reaped.requeued).toBe(1);
      const done = await runApply(s);
      expect(done.status).toBe('succeeded');
    } finally {
      transitions.environment = realEnvironment;
    }
    expect(applyCalls).toBe(1);
    const attempts = await db.operationAttempt.findMany({
      where: { operationId: s.operationId },
      orderBy: { attemptNumber: 'asc' },
    });
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.phaseReached).toBe('finalize');
    expect(attempts[1]?.phaseReached).toBe('finalize');
    const phases = (
      await db.domainEvent.findMany({
        where: { subjectId: s.operationId, type: 'operation.phase_changed' },
        orderBy: { seq: 'asc' },
      })
    ).map((x) => (x.data as { phase: string }).phase);
    // The second attempt never enters verify_approval or provision again.
    expect(phases).toEqual([
      'verify_approval',
      'provision',
      'verify_health',
      'finalize',
      'verify_health',
      'finalize',
    ]);
    expect(await env(s.envId)).toMatchObject({ status: 'ready' });
    expect((await envEvents(s.envId)).filter((x) => x.type === 'environment.ready')).toHaveLength(1);
  });
});

describe('apply: secrets are masked', () => {
  it('a generated password appears in no log line, event, operation result, outbox payload or captured log', async () => {
    const s = await approved();
    const done = await runApply(s);
    expect(done.status).toBe('succeeded');
    const rows = await db.secret.findMany({ where: { organizationId: t.org.id, scopeKey: s.envId } });
    expect(rows.length).toBeGreaterThan(0);
    const values = rows.map((row) => TEST_SECRET_BOX.open(Buffer.from(row.ciphertext)));
    expect(values.every((v) => v.length >= 32)).toBe(true);

    const everything = JSON.stringify(
      [
        await db.operationLogLine.findMany({ where: { operationId: s.operationId } }),
        await db.domainEvent.findMany({ where: { organizationId: t.org.id } }),
        (await op(s.operationId)).result,
        await db.outboxMessage.findMany({ where: { organizationId: t.org.id } }),
        await db.operation.findMany({ where: { environmentId: s.envId } }),
        await db.auditEvent.findMany({ where: { organizationId: t.org.id } }),
        logged,
      ],
      (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
    );
    for (const value of values) expect(everything).not.toContain(value);
  });

  it('a secret value in an adapter error message is masked before it is stored', async () => {
    const leak = 'super-secret-value-0123456789abcdef0123456789';
    h.deps.services.secrets = {
      materialize: () => Promise.resolve({ kind: 'values', values: { 'gen:db': leak } }),
    };
    h.deps.adapters = {
      ...base,
      simulated: {
        ...base.simulated,
        apply: () => Promise.reject(new AdapterError('TF_APPLY_FAILED', `terraform said ${leak}`)),
      },
    };
    try {
      const s = await approved();
      startWorker();
      await until(async () => ['failed', 'retry_wait'].includes((await op(s.operationId)).status), 10_000);
      await stopWorkers();
      const all = JSON.stringify(
        [
          await db.operationLogLine.findMany({ where: { operationId: s.operationId } }),
          await op(s.operationId),
          logged,
        ],
        (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value),
      );
      expect(all).not.toContain(leak);
    } finally {
      h.deps.adapters = { ...base, simulated };
      h.deps.services.secrets = createSecretMaterializer({ db: h.db, box: TEST_SECRET_BOX, keyVersion: 1 });
    }
  });
});
