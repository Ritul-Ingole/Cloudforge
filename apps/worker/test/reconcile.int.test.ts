import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { createProvisionerRegistry } from '@cloudforge/provisioner';
import type { ProvisionerAdapter } from '@cloudforge/provisioner';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createConsumer } from '../src/consumer/loop.js';
import { createRegistry } from '../src/handlers/registry.js';
import { createRelay } from '../src/relay/relay.js';
import { orphanScanJob } from '../src/scheduler/jobs/orphan-scan.js';
import { periodicReconcileJob } from '../src/scheduler/jobs/periodic-reconcile.js';
import { retryDispatchJob } from '../src/scheduler/jobs/retry-dispatch.js';
import { setupLifecycle } from './api-harness.js';
import { createHarness, until } from './helpers.js';

const lc = await setupLifecycle('wk-reconcile');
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

// Counts the provider mutations and lets a test act right after an apply crashed (the unknown outcome).
const hooks: { afterUnknownApply?: () => Promise<void> } = {};
let applyCalls = 0;
const base = createProvisionerRegistry();
const simulated: ProvisionerAdapter = {
  ...base.simulated,
  async apply(input, ctx) {
    applyCalls += 1;
    try {
      return await base.simulated.apply(input, ctx);
    } catch (err) {
      await hooks.afterUnknownApply?.();
      throw err;
    }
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
type Fault = { point: string; mode: string; times: number; code?: string };
const setSim = (faults: Fault[] = []) =>
  db.deploymentTarget.update({
    where: { id: lc.sim.id },
    data: { config: { kind: 'simulated', delays: ZERO, faults } },
  });

beforeEach(async () => {
  h.clock.set(new Date());
  applyCalls = 0;
  delete hooks.afterUnknownApply;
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
const envPath = (id: string, rest = '') => r.orgPath(`/environments/${id}${rest}`);
const opsOf = (envId: string, type: string) =>
  db.operation.findMany({
    where: { environmentId: envId, type: type as 'reconcile' },
    orderBy: { createdAt: 'asc' },
  });
const jobContext = () => ({
  deps: h.deps,
  signal: new AbortController().signal,
  now: () => h.clock.now(),
  logger: h.deps.logger,
});
const stateFile = (orgId: string, envId: string): string =>
  path.join(h.deps.dataDir, 'simulated', orgId, `${envId}.json`);
type StateFile = { resources: { address: string; labels: Record<string, string> }[]; faultCounters: unknown };
const readState = (envId: string, orgId = t.org.id): StateFile =>
  JSON.parse(readFileSync(stateFile(orgId, envId), 'utf8')) as StateFile;

type Seed = { planId: string; envId: string; digest: string };

/** A new environment whose plan was prepared by the real prepare handler and awaits approval. */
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

/** Approves with the apply queued. No worker runs here; the caller decides when. */
async function approveQueued(s: Seed): Promise<void> {
  const res = await t.developer.agent.call('post', r.orgPath(`/plans/${s.planId}/approvals`), {
    executionPlanDigest: s.digest,
    acknowledgedCostUsdPerHour: '10',
    applyImmediately: true,
  });
  expect(res.status).toBe(201);
}

/** An environment that an apply has made `ready`. */
async function ready(): Promise<Seed> {
  const s = await awaiting();
  await approveQueued(s);
  startWorker();
  await until(async () => (await env(s.envId)).status === 'ready', 10_000);
  await stopWorkers();
  return s;
}

/** The apply of the environment, whichever status it ended in. */
const applyOf = (planId: string) => db.operation.findFirstOrThrow({ where: { planId, type: 'apply' } });

/** An environment in `needs_intervention` with nothing applied. */
async function intervention(): Promise<string> {
  const { envId } = await lc.simEnvironment();
  await db.environment.update({
    where: { id: envId },
    data: { status: 'needs_intervention', needsInterventionReason: 'TF_OUTCOME_UNKNOWN' },
  });
  return envId;
}

describe('reconcile after an unknown outcome', () => {
  it('FI-03: an unknown apply that left a healthy environment ends ready, and the apply ran once', async () => {
    const s = await awaiting();
    await setSim([{ point: 'apply', mode: 'unknown', times: 1 }]);
    await approveQueued(s);
    startWorker();
    await until(async () => (await env(s.envId)).status === 'ready', 10_000);
    await stopWorkers();

    expect((await applyOf(s.planId)).status).toBe('outcome_unknown');
    const [reconcile] = await opsOf(s.envId, 'reconcile');
    expect(reconcile).toMatchObject({
      status: 'succeeded',
      reason: 'outcome_unknown_apply',
      planId: s.planId,
    });
    expect(await plan(s.planId)).toMatchObject({ status: 'applied' });
    const row = await env(s.envId);
    expect(row.lastAppliedPlanId).toBe(s.planId);
    expect(row.endpoints).not.toEqual([]);
    expect(row.activeOperationId).toBeNull();
    const resources = await db.resource.findMany({ where: { environmentId: s.envId } });
    expect(resources.length).toBeGreaterThan(0);
    expect(resources.every((res) => res.status === 'present')).toBe(true);
    expect(applyCalls).toBe(1);
    expect(await opsOf(s.envId, 'apply')).toHaveLength(1);
  });

  it('FI-03: an unknown apply that left a resource missing ends failed, and the apply ran once', async () => {
    const s = await awaiting();
    await setSim([{ point: 'apply', mode: 'unknown', times: 1 }]);
    await approveQueued(s);
    // The crash wrote the whole state. Remove one resource, as if the provider lost it.
    hooks.afterUnknownApply = () => {
      const file = stateFile(t.org.id, s.envId);
      const state = readState(s.envId);
      writeFileSync(file, JSON.stringify({ ...state, resources: state.resources.slice(1) }));
      return Promise.resolve();
    };
    startWorker();
    await until(async () => (await env(s.envId)).status === 'failed', 10_000);
    await stopWorkers();

    const failedPlan = await plan(s.planId);
    expect(failedPlan.status).toBe('failed');
    expect(failedPlan.statusReason).toBe('TF_STATE_MISMATCH');
    expect((await opsOf(s.envId, 'reconcile'))[0]).toMatchObject({ status: 'succeeded' });
    expect(applyCalls).toBe(1);
  });

  it('a delete asked for during an unknown apply waits for the reconcile, then destroys', async () => {
    const s = await awaiting();
    await setSim([{ point: 'apply', mode: 'unknown', times: 1 }]);
    await approveQueued(s);
    let answered: number | null = null;
    hooks.afterUnknownApply = async () => {
      answered = (await t.developer.agent.call('delete', envPath(s.envId))).status;
    };
    startWorker();
    await until(async () => (await env(s.envId)).status === 'deleted', 10_000);
    await stopWorkers();

    expect(answered).toBe(202);
    expect((await applyOf(s.planId)).status).toBe('outcome_unknown');
    expect((await opsOf(s.envId, 'reconcile'))[0]).toMatchObject({ status: 'succeeded' });
    expect((await opsOf(s.envId, 'destroy'))[0]).toMatchObject({ status: 'succeeded' });
    expect(applyCalls).toBe(1);
  });

  it('an unknown destroy is destroyed again twice, then the environment needs intervention', async () => {
    const s = await ready();
    await setSim([{ point: 'destroy', mode: 'fail', code: 'TF_TIMEOUT', times: 3 }]);
    expect((await t.developer.agent.call('delete', envPath(s.envId))).status).toBe(202);
    startWorker();
    await until(async () => (await env(s.envId)).status === 'needs_intervention', 15_000);
    await stopWorkers();

    const destroys = await opsOf(s.envId, 'destroy');
    expect(destroys.map((d) => d.status)).toEqual(['outcome_unknown', 'outcome_unknown', 'outcome_unknown']);
    const reconciles = await opsOf(s.envId, 'reconcile');
    expect(reconciles.map((x) => [x.reason, x.status])).toEqual([
      ['outcome_unknown_destroy', 'succeeded'],
      ['outcome_unknown_destroy', 'succeeded'],
      ['outcome_unknown_destroy', 'succeeded'],
    ]);
    const row = await env(s.envId);
    expect(row.needsInterventionReason).toBe('TF_OUTCOME_UNKNOWN');
    expect(row.activeOperationId).toBeNull();
    expect(readState(s.envId).resources.length).toBeGreaterThan(0);
  });

  it('an unknown destroy that removed everything ends deleted', async () => {
    const s = await ready();
    await setSim([{ point: 'destroy', mode: 'fail', code: 'TF_TIMEOUT', times: 1 }]);
    expect((await t.developer.agent.call('delete', envPath(s.envId))).status).toBe(202);
    // The provider finished the destroy although the worker lost the result.
    const file = stateFile(t.org.id, s.envId);
    const destroyOp = await db.operation.findFirstOrThrow({
      where: { environmentId: s.envId, type: 'destroy' },
    });
    startWorker();
    await until(async () => (await op(destroyOp.id)).status === 'outcome_unknown', 10_000);
    writeFileSync(file, JSON.stringify({ ...readState(s.envId), resources: [] }));
    await until(async () => (await env(s.envId)).status === 'deleted', 10_000);
    await stopWorkers();
    expect((await opsOf(s.envId, 'destroy')).map((d) => d.status)).toEqual(['outcome_unknown']);
  });
});

describe('admin reconcile', () => {
  it('from needs_intervention after an exhausted unknown apply: the stuck plan is resolved', async () => {
    const s = await awaiting();
    await setSim([
      { point: 'apply', mode: 'unknown', times: 1 },
      { point: 'observe', mode: 'fail', times: 3 },
    ]);
    await approveQueued(s);
    startWorker();
    await until(async () => (await opsOf(s.envId, 'reconcile')).length === 1, 10_000);
    const reconcileId = (await opsOf(s.envId, 'reconcile'))[0]?.id ?? '';
    for (let i = 0; i < 6; i += 1) {
      await until(async () => ['retry_wait', 'failed'].includes((await op(reconcileId)).status), 10_000);
      if ((await op(reconcileId)).status === 'failed') break;
      await db.operation.update({ where: { id: reconcileId }, data: { nextAttemptAt: new Date(0) } });
      await retryDispatchJob.run(jobContext());
    }
    await until(async () => (await op(reconcileId)).status === 'failed', 10_000);

    const stuck = await env(s.envId);
    expect(stuck.status).toBe('needs_intervention');
    expect(stuck.needsInterventionReason).toBe('TARGET_UNAVAILABLE');
    expect((await op(reconcileId)).failureCode).toBe('TARGET_UNAVAILABLE');
    expect((await plan(s.planId)).status).toBe('applying');

    const res = await t.owner.agent.call('post', envPath(s.envId, '/reconcile'));
    expect(res.status).toBe(202);
    const adminId = (res.body as { operation: { id: string } }).operation.id;
    await until(async () => (await op(adminId)).status === 'succeeded', 10_000);
    await stopWorkers();

    expect(await op(adminId)).toMatchObject({ reason: 'admin', type: 'reconcile' });
    expect((await plan(s.planId)).status).toBe('applied');
    const row = await env(s.envId);
    expect(row.status).toBe('ready');
    expect(row.needsInterventionReason).toBeNull();
    expect(applyCalls).toBe(1);
  });

  it('from needs_intervention with nothing observed: ends failed', async () => {
    const envId = await intervention();
    const res = await t.owner.agent.call('post', envPath(envId, '/reconcile'));
    expect(res.status).toBe(202);
    const adminId = (res.body as { operation: { id: string } }).operation.id;
    startWorker();
    await until(async () => (await op(adminId)).status === 'succeeded', 10_000);
    await stopWorkers();
    // Nothing is present, so the admin row says failed (needs_intervention allows it).
    expect((await env(envId)).status).toBe('failed');
  });
});

describe('periodic reconcile', () => {
  it('three failed health checks degrade the environment, a healthy one makes it ready again', async () => {
    const s = await ready();
    // Only this environment may be picked: hold back every other one with a delete intent.
    await db.environment.updateMany({
      where: { id: { not: s.envId } },
      data: { deleteRequestedAt: new Date() },
    });
    await setSim([{ point: 'health', mode: 'fail', times: 3 }]);
    startWorker();

    const tick = async (n: number): Promise<void> => {
      expect(await periodicReconcileJob.run(jobContext())).toMatchObject({ claimed: 1 });
      await until(
        async () => (await opsOf(s.envId, 'reconcile')).filter((x) => x.status === 'succeeded').length === n,
        10_000,
      );
    };
    await tick(1);
    expect(await env(s.envId)).toMatchObject({ status: 'ready', consecutiveHealthFailures: 1 });
    await tick(2);
    expect(await env(s.envId)).toMatchObject({ status: 'ready', consecutiveHealthFailures: 2 });
    await tick(3);
    expect(await env(s.envId)).toMatchObject({ status: 'degraded', consecutiveHealthFailures: 3 });
    await tick(4);
    expect(await env(s.envId)).toMatchObject({ status: 'ready', consecutiveHealthFailures: 0 });
    await stopWorkers();

    const reasons = new Set((await opsOf(s.envId, 'reconcile')).map((x) => x.reason));
    expect([...reasons]).toEqual(['periodic']);
  });

  it('skips an environment that is busy or has a delete intent', async () => {
    const s = await ready();
    await db.environment.updateMany({
      where: { id: { not: s.envId } },
      data: { deleteRequestedAt: new Date() },
    });
    await db.environment.update({ where: { id: s.envId }, data: { deleteRequestedAt: new Date() } });
    expect(await periodicReconcileJob.run(jobContext())).toMatchObject({ claimed: 0, failed: 0 });
    await db.environment.update({ where: { id: s.envId }, data: { deleteRequestedAt: null } });
    const queued = await periodicReconcileJob.run(jobContext());
    expect(queued).toMatchObject({ claimed: 1, failed: 0 });
    // The reconcile now holds the mutex: the next tick skips the environment without an error.
    expect(await periodicReconcileJob.run(jobContext())).toMatchObject({ claimed: 0, failed: 0 });
  });
});

describe('orphan scan', () => {
  /** Writes a state file of the simulator with resources labelled for `labelEnv` (an orphan, or a foreign one). */
  function seedState(orgId: string, envId: string, labelEnv: string, count: number): void {
    const resources = Array.from({ length: count }, (_, i) => ({
      address: `sim_container.orphan_${String(i)}`,
      type: 'sim_container',
      providerId: `sim-orphan-${String(i)}`,
      labels: { 'cloudforge.env': labelEnv, 'cloudforge.org': orgId },
    }));
    mkdirSync(path.dirname(stateFile(orgId, envId)), { recursive: true });
    writeFileSync(stateFile(orgId, envId), JSON.stringify({ resources, faultCounters: {} }));
  }
  const removedAudits = () =>
    db.auditEvent.findMany({ where: { action: 'orphan.removed', organizationId: t.org.id } });

  it('T-LIFE-12: resources of a deleted or missing environment are removed, audited and counted', async () => {
    const live = await ready();
    const gone = await ready();
    await db.environment.update({
      where: { id: gone.envId },
      data: { status: 'deleted', deletedAt: new Date() },
    });
    const goneCount = readState(gone.envId).resources.length;
    const missingEnv = newId();
    seedState(t.org.id, missingEnv, missingEnv, 2);
    const missingOrg = newId();
    const strayEnv = newId();
    seedState(missingOrg, strayEnv, strayEnv, 1);
    const liveCount = readState(live.envId).resources.length;
    const before = (await removedAudits()).length;

    const result = await orphanScanJob.run(jobContext());

    expect(result).toEqual({ found: goneCount + 2 + 1, removed: goneCount + 2 + 1, left: 0 });
    expect(readState(gone.envId).resources).toEqual([]);
    expect(readState(missingEnv).resources).toEqual([]);
    expect(readState(strayEnv, missingOrg).resources).toEqual([]);
    expect(readState(live.envId).resources).toHaveLength(liveCount);
    expect(h.recorder.last('cf_orphans', { target: 'simulated' })).toBe(0);

    const audits = (await removedAudits()).slice(before);
    expect(audits.map((a) => a.targetId).sort()).toEqual([gone.envId, missingEnv].sort());
    expect(audits.every((a) => a.actorType === 'system' && a.outcome === 'success')).toBe(true);
    // The organization row of the stray files is gone: no audit row could be written.
    expect(await db.auditEvent.count({ where: { action: 'orphan.removed', targetId: strayEnv } })).toBe(0);

    // A second scan finds nothing.
    expect(await orphanScanJob.run(jobContext())).toEqual({ found: 0, removed: 0, left: 0 });
  });

  it('T-LIFE-12: orphans whose destroy plan fails the ownership check are reported and left in place', async () => {
    const live = await ready();
    const strayEnv = newId();
    // The state file of a missing environment also holds a resource that belongs to a live environment.
    const mine = {
      address: 'sim_container.mine',
      labels: { 'cloudforge.env': strayEnv, 'cloudforge.org': t.org.id },
    };
    const theirs = {
      address: 'sim_container.theirs',
      labels: { 'cloudforge.env': live.envId, 'cloudforge.org': t.org.id },
    };
    mkdirSync(path.dirname(stateFile(t.org.id, strayEnv)), { recursive: true });
    writeFileSync(
      stateFile(t.org.id, strayEnv),
      JSON.stringify({
        resources: [mine, theirs].map((x) => ({ ...x, type: 'sim_container', providerId: `p-${x.address}` })),
        faultCounters: {},
      }),
    );
    const result = await orphanScanJob.run(jobContext());
    expect(result).toEqual({ found: 1, removed: 0, left: 1 });
    expect(h.recorder.last('cf_orphans', { target: 'simulated' })).toBe(1);
    expect(readState(strayEnv).resources).toHaveLength(2);
    expect(await db.auditEvent.count({ where: { action: 'orphan.removed', targetId: strayEnv } })).toBe(0);
    // Clean up so later scans start empty.
    writeFileSync(stateFile(t.org.id, strayEnv), JSON.stringify({ resources: [], faultCounters: {} }));
  });
});
