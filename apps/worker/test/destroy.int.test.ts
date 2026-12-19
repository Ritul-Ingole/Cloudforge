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
import { retryDispatchJob } from '../src/scheduler/jobs/retry-dispatch.js';
import { ttlExpiryJob } from '../src/scheduler/jobs/ttl-expiry.js';
import { setupLifecycle } from './api-harness.js';
import { createHarness, until } from './helpers.js';

const lc = await setupLifecycle('wk-destroy');
const { r, t, db } = lc;
const h = await createHarness({}, { td: r.h.td, db: r.h.deps.db });

const POLICY = {
  ...DEFAULT_ORG_POLICY,
  quotas: { maxActiveEnvironments: { simulated: 500, local_docker: 500, aws: 500 } },
};
await db.orgPolicy.update({ where: { organizationId: t.org.id }, data: { settings: POLICY } });

// Hooks run inside the simulated adapter, so a test can act while the worker is in a given phase.
const hooks: {
  beforeApply?: () => Promise<void>;
  beforeHealth?: (ctx: Parameters<ProvisionerAdapter['verifyHealth']>[1]) => Promise<void>;
} = {};
const base = createProvisionerRegistry();
const simulated: ProvisionerAdapter = {
  ...base.simulated,
  async apply(input, ctx) {
    await hooks.beforeApply?.();
    return base.simulated.apply(input, ctx);
  },
  async verifyHealth(input, ctx) {
    await hooks.beforeHealth?.(ctx);
    return base.simulated.verifyHealth(input, ctx);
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
  delete hooks.beforeApply;
  delete hooks.beforeHealth;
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
const applyOp = (planId: string) => db.operation.findFirstOrThrow({ where: { planId, type: 'apply' } });
const destroyOpOf = (envId: string) =>
  db.operation.findFirstOrThrow({
    where: { environmentId: envId, type: 'destroy' },
    orderBy: { createdAt: 'desc' },
  });
const envPath = (id: string, rest = '') => r.orgPath(`/environments/${id}${rest}`);
const isDeleted = (id: string) => until(async () => (await env(id)).status === 'deleted', 10_000);
const jobContext = () => ({
  deps: h.deps,
  signal: new AbortController().signal,
  now: () => h.clock.now(),
  logger: h.deps.logger,
});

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
  await until(async () => (await applyOp(s.planId)).status === 'succeeded', 10_000);
  await stopWorkers();
  expect((await env(s.envId)).status).toBe('ready');
  return s;
}

/** An environment in `needs_intervention` with nothing applied. Only a forced destroy acts on it. */
async function intervention(): Promise<{ envId: string; name: string }> {
  const { envId } = await lc.simEnvironment();
  const row = await env(envId);
  await db.environment.update({
    where: { id: envId },
    data: { status: 'needs_intervention', needsInterventionReason: 'TF_DESTROY_FAILED' },
  });
  return { envId, name: row.name };
}

/** The state file of the simulator for one environment (`${dataDir}/simulated/<org>/<env>.json`). */
const stateFile = (envId: string): string =>
  path.join(h.deps.dataDir, 'simulated', t.org.id, `${envId}.json`);

describe('destroy', () => {
  it('T-LIFE-10: a TTL expiry requests the delete, and the destroy deletes the environment', async () => {
    const s = await ready();
    await db.environment.update({
      where: { id: s.envId },
      data: { expiresAt: new Date(h.clock.now().getTime() - 3_600_000) },
    });

    await ttlExpiryJob.run(jobContext());
    const requested = await env(s.envId);
    expect(requested.deleteReason).toBe('ttl');
    expect(requested.deleteRequestedBy).toBe('system:ttl');
    expect(requested.status).toBe('deleting');

    startWorker();
    await isDeleted(s.envId);
    await stopWorkers();
    expect((await destroyOpOf(s.envId)).status).toBe('succeeded');
    const resources = await db.resource.findMany({ where: { environmentId: s.envId } });
    expect(resources.every((res) => res.status === 'absent')).toBe(true);
    expect((await plan(s.planId)).status).toBe('applied');
  });

  it('T-LIFE-10: the TTL job leaves an environment that needs intervention alone', async () => {
    const { envId } = await intervention();
    await db.environment.update({
      where: { id: envId },
      data: { expiresAt: new Date(h.clock.now().getTime() - 3_600_000) },
    });
    await ttlExpiryJob.run(jobContext());
    const row = await env(envId);
    expect(row.status).toBe('needs_intervention');
    expect(row.deleteRequestedAt).toBeNull();
  });

  it('T-LIFE-11: a delete before verify_approval cancels the apply and supersedes the approved plan', async () => {
    const s = await awaiting();
    await approveQueued(s);
    const res = await t.developer.agent.call('delete', envPath(s.envId));
    expect(res.status).toBe(202);

    expect((await env(s.envId)).status).toBe('deleted');
    expect((await plan(s.planId)).status).toBe('superseded');
    expect((await applyOp(s.planId)).status).toBe('cancelled');
    const approval = await db.approval.findFirstOrThrow({ where: { planId: s.planId } });
    expect(approval.status).toBe('invalidated');
  });

  it('T-LIFE-11 (FI-08): a delete during provision lets the apply finish, then destroys', async () => {
    const s = await awaiting();
    await approveQueued(s);
    let answered: number | null = null;
    hooks.beforeApply = async () => {
      if (answered !== null) return;
      const res = await t.developer.agent.call('delete', envPath(s.envId));
      answered = res.status;
    };
    startWorker();
    await isDeleted(s.envId);
    await stopWorkers();

    expect(answered).toBe(202);
    expect((await applyOp(s.planId)).status).toBe('succeeded');
    expect((await destroyOpOf(s.envId)).status).toBe('succeeded');
    expect((await plan(s.planId)).status).toBe('applied');
  });

  it('T-LIFE-11 (FI-09): a delete during verify_health stops the checks, fails the plan, then destroys', async () => {
    const s = await awaiting();
    await approveQueued(s);
    let answered: number | null = null;
    hooks.beforeHealth = async (ctx) => {
      if (answered !== null) return;
      const res = await t.developer.agent.call('delete', envPath(s.envId));
      answered = res.status;
      // Wait until the heartbeat has seen the cancel, so the check that follows runs under a cancel request.
      await until(() => Promise.resolve(ctx.isCancelRequested()), 5_000);
    };
    startWorker();
    await isDeleted(s.envId);
    await stopWorkers();

    expect(answered).toBe(202);
    expect((await applyOp(s.planId)).status).toBe('cancelled');
    const failedPlan = await plan(s.planId);
    expect(failedPlan.status).toBe('failed');
    expect(failedPlan.statusReason).toBe('CANCELLED');
    expect((await destroyOpOf(s.envId)).status).toBe('succeeded');
  });

  it('a forced destroy from needs_intervention deletes the environment', async () => {
    const { envId, name } = await intervention();
    const res = await t.owner.agent.call('post', envPath(envId, '/force-destroy'), { confirmName: name });
    expect(res.status).toBe(202);

    startWorker();
    await isDeleted(envId);
    await stopWorkers();
    const row = await env(envId);
    expect(row.deleteReason).toBe('admin_force');
    expect(row.needsInterventionReason).toBeNull();
    expect((await destroyOpOf(envId)).status).toBe('succeeded');
  });

  it('retry exhaustion: four failed destroys leave the environment in needs_intervention', async () => {
    const { envId, name } = await intervention();
    const forced = await t.owner.agent.call('post', envPath(envId, '/force-destroy'), { confirmName: name });
    expect(forced.status).toBe(202);
    const operationId = (forced.body as { operation: { id: string } }).operation.id;
    await setSim([{ point: 'destroy', mode: 'fail', times: 10 }]);

    startWorker();
    // Each retry waits for its backoff; the test moves the due time into the past and dispatches it.
    for (let i = 0; i < 6; i += 1) {
      await until(async () => ['retry_wait', 'failed'].includes((await op(operationId)).status), 10_000);
      if ((await op(operationId)).status === 'failed') break;
      await db.operation.update({ where: { id: operationId }, data: { nextAttemptAt: new Date(0) } });
      await retryDispatchJob.run(jobContext());
    }
    await until(async () => (await op(operationId)).status === 'failed', 10_000);
    await stopWorkers();

    const finished = await op(operationId);
    expect(finished.failureCode).toBe('TF_DESTROY_FAILED');
    expect(await db.operationAttempt.count({ where: { operationId } })).toBe(4);
    const row = await env(envId);
    expect(row.status).toBe('needs_intervention');
    expect(row.needsInterventionReason).toBe('TF_DESTROY_FAILED');
  });

  it('T-POL-03: a foreign resource in the destroy plan needs intervention and nothing is deleted', async () => {
    const { envId, name } = await intervention();
    const foreignOwner = newId();
    mkdirSync(path.dirname(stateFile(envId)), { recursive: true });
    writeFileSync(
      stateFile(envId),
      JSON.stringify({
        resources: [
          {
            address: 'sim_container.foreign',
            type: 'sim_container',
            providerId: 'sim-foreign',
            labels: { 'cloudforge.env': foreignOwner },
          },
        ],
        faultCounters: {},
      }),
    );
    const forced = await t.owner.agent.call('post', envPath(envId, '/force-destroy'), { confirmName: name });
    expect(forced.status).toBe(202);
    const operationId = (forced.body as { operation: { id: string } }).operation.id;

    startWorker();
    await until(async () => (await op(operationId)).status === 'failed', 10_000);
    await stopWorkers();

    const finished = await op(operationId);
    expect(finished.failureCode).toBe('DESTROY_OWNERSHIP_VIOLATION');
    expect(finished.attemptCount).toBe(1);
    const row = await env(envId);
    expect(row.status).toBe('needs_intervention');
    expect(row.needsInterventionReason).toBe('DESTROY_OWNERSHIP_VIOLATION');
    const left = JSON.parse(readFileSync(stateFile(envId), 'utf8')) as { resources: unknown[] };
    expect(left.resources).toHaveLength(1);
  });
});
