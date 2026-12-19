import { createFakeClock, createLogger, isAppError, newId } from '@cloudforge/core';
import { createDb } from '@cloudforge/db';
import type { TxDb } from '@cloudforge/db';
import { createTestDatabase, seedGithubOrg } from '@cloudforge/test-utils';
import { afterAll, describe, expect, it } from 'vitest';
import { createTransitionService } from '../src/services/transitions.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 6 });
const clock = createFakeClock('2027-06-01T00:00:00Z');
const svc = createTransitionService({
  db,
  clock,
  logger: createLogger({ service: 'script', level: 'silent' }),
  ids: { newId },
});

afterAll(async () => {
  await db.close();
  await td.drop();
});

type Seed = Awaited<ReturnType<typeof seedGithubOrg>> & { specRevisionId: string };
type EnvStatus =
  'pending' | 'provisioning' | 'ready' | 'updating' | 'failed' | 'deleting' | 'needs_intervention';
type PlanStatus = 'compiled' | 'preparing' | 'awaiting_approval' | 'approved' | 'applying';
type OpType = 'prepare' | 'apply' | 'destroy' | 'reconcile';
type OpStatus = 'queued' | 'running' | 'cancel_requested' | 'retry_wait';

const run = <T>(fn: (tx: TxDb) => Promise<T>): Promise<T> => db.withTransaction(fn);
const sha = (c: string): string => c.repeat(40);
const rollback = new Error('forced rollback');

async function fresh(): Promise<Seed> {
  const s = await seedGithubOrg(td.db);
  const specRevisionId = newId();
  await td.db.specRevision.create({
    data: {
      id: specRevisionId,
      organizationId: s.organizationId,
      specId: s.specId,
      revision: 1,
      source: 'manual',
      contentYaml: 'version: 1',
      normalized: {},
      specDigest: 'a'.repeat(64),
      schemaVersion: 'v1',
    },
  });
  return { ...s, specRevisionId };
}

async function makeEnv(
  s: Seed,
  status: EnvStatus,
  o: Partial<{
    activeOperationId: string;
    openPlanId: string;
    lastAppliedPlanId: string;
    deleteRequestedAt: Date;
    deleteReason: 'ttl' | 'manual';
  }> = {},
): Promise<string> {
  const id = newId();
  await td.db.environment.create({
    data: {
      id,
      organizationId: s.organizationId,
      projectId: s.projectId,
      targetId: s.targetId,
      specId: s.specId,
      name: `env-${id.slice(-8)}`,
      nameKey: `env-${id.slice(-8)}`,
      status,
      refType: 'branch',
      refName: 'main',
      ttlHours: 24,
      expiresAt: new Date('2099-01-01T00:00:00Z'),
      ...o,
    },
  });
  return id;
}

async function makePlan(
  s: Seed,
  environmentId: string,
  status: PlanStatus,
  withExecutionPlan = false,
): Promise<string> {
  const id = newId();
  await td.db.plan.create({ data: planData(s, id, environmentId, status) });
  if (withExecutionPlan) {
    const executionPlanId = await makePlanExecution(s, id);
    await td.db.plan.update({ where: { id }, data: { executionPlanId } });
  }
  return id;
}

function planData(s: Seed, id: string, environmentId: string, status: PlanStatus) {
  return {
    id,
    organizationId: s.organizationId,
    environmentId,
    specRevisionId: s.specRevisionId,
    action: 'create' as const,
    status,
    commitSha: sha('1'),
    planningProfile: 'balanced',
    compilerVersion: '1.0.0',
    catalogVersion: 'c1',
    policyVersion: 'p1',
    pricingVersion: 'pr1',
    document: {},
    costHourlyUsd: '0.5',
    costStatus: 'exact',
  };
}

async function makeApproval(s: Seed, planId: string): Promise<string> {
  const plan = await td.db.plan.findUniqueOrThrow({ where: { id: planId } });
  const executionPlanId = plan.executionPlanId ?? (await makePlanExecution(s, planId));
  const id = newId();
  await td.db.approval.create({
    data: {
      id,
      organizationId: s.organizationId,
      planId,
      executionPlanId,
      status: 'active',
      binding: {},
      bindingDigest: 'c'.repeat(64),
      costCeilingUsdPerHour: '1',
      expiresAt: new Date('2099-01-01T00:00:00Z'),
    },
  });
  return id;
}

async function makePlanExecution(s: Seed, planId: string): Promise<string> {
  const id = newId();
  await td.db.executionPlan.create({
    data: {
      id,
      organizationId: s.organizationId,
      planId,
      operationId: newId(),
      status: 'accepted',
      targetKind: 'simulated',
      executionPlanDigest: 'b'.repeat(64),
      changeSummary: {},
      conformance: {},
      policyResult: {},
      imageDigests: {},
      expiresAt: new Date('2099-01-01T00:00:00Z'),
    },
  });
  return id;
}

async function makeOp(
  s: Seed,
  environmentId: string,
  type: OpType,
  status: OpStatus,
  o: { phase?: string } = {},
): Promise<string> {
  const id = newId();
  await td.db.operation.create({
    data: {
      id,
      organizationId: s.organizationId,
      type,
      status,
      phase: o.phase ?? null,
      environmentId,
      projectId: s.projectId,
      requestedBy: 'system:test',
      maxAttempts: 3,
      attemptCount: 1,
      correlationId: newId(),
    },
  });
  return id;
}

async function eventTypes(environmentId: string): Promise<string[]> {
  const rows = await td.db.domainEvent.findMany({ where: { environmentId }, orderBy: { seq: 'asc' } });
  return rows.map((r) => r.type);
}

const envRow = (id: string) => td.db.environment.findUniqueOrThrow({ where: { id } });
const planRow = (id: string) => td.db.plan.findUniqueOrThrow({ where: { id } });
const opRows = (environmentId: string) =>
  td.db.operation.findMany({ where: { environmentId }, orderBy: { id: 'asc' } });
const outboxCount = (organizationId: string) => td.db.outboxMessage.count({ where: { organizationId } });
const eventCount = (organizationId: string) => td.db.domainEvent.count({ where: { organizationId } });

async function errorOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return isAppError(e) ? e.code : String(e);
  }
  return 'no error';
}

describe('environment mutex', () => {
  it('T-LIFE-02 loser gets ENVIRONMENT_BUSY and, caught inside the same transaction, leaves one operation and one outbox row', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'pending');
    const claim = (tx: TxDb) =>
      svc.claimEnvironmentMutex(tx, {
        organizationId: s.organizationId,
        environmentId: envId,
        operation: { type: 'prepare', requestedBy: 'system:test' },
      });
    const codes: string[] = [];
    await run(async (tx) => {
      await claim(tx);
      codes.push(await errorOf(claim(tx)));
    });
    expect(codes).toEqual(['ENVIRONMENT_BUSY']);
    const ops = await opRows(envId);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ status: 'queued', type: 'prepare', maxAttempts: 3 });
    expect(await outboxCount(s.organizationId)).toBe(1);
    const env = await envRow(envId);
    expect(env.activeOperationId).toBe(ops[0]?.id);
    expect(env.version).toBe(2);
    expect(await eventTypes(envId)).toEqual(['operation.queued']);
  });

  it('T-LIFE-02 two concurrent transactions: exactly one operation row, the other gets ENVIRONMENT_BUSY', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'ready');
    const claim = () =>
      run((tx) =>
        svc.claimEnvironmentMutex(tx, {
          organizationId: s.organizationId,
          environmentId: envId,
          operation: { type: 'apply', requestedBy: 'system:test' },
        }),
      );
    const results = await Promise.allSettled([claim(), claim()]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(isAppError(failed[0]?.reason) && failed[0].reason.code).toBe('ENVIRONMENT_BUSY');
    expect(await opRows(envId)).toHaveLength(1);
    expect(await outboxCount(s.organizationId)).toBe(1);
  });

  it('rejects analyze and uses the max attempts table', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'ready');
    const analyze = run((tx) =>
      svc.claimEnvironmentMutex(tx, {
        organizationId: s.organizationId,
        environmentId: envId,
        operation: { type: 'analyze' as never, requestedBy: 'system:test' },
      }),
    );
    expect(await errorOf(analyze)).toBe('INTERNAL');
    expect(await opRows(envId)).toHaveLength(0);
    await run((tx) =>
      svc.claimEnvironmentMutex(tx, {
        organizationId: s.organizationId,
        environmentId: envId,
        operation: { type: 'apply', requestedBy: 'system:test' },
      }),
    );
    expect((await opRows(envId))[0]?.maxAttempts).toBe(3);
  });

  it('does not find an environment of another organization', async () => {
    const a = await fresh();
    const b = await fresh();
    const envId = await makeEnv(a, 'ready');
    const code = await errorOf(
      run((tx) =>
        svc.claimEnvironmentMutex(tx, {
          organizationId: b.organizationId,
          environmentId: envId,
          operation: { type: 'apply', requestedBy: 'system:test' },
        }),
      ),
    );
    expect(code).toBe('NOT_FOUND');
  });
});

describe('environment transitions and events', () => {
  it('T-EVT-01 emits status_changed then the specific event, in order', async () => {
    const s = await fresh();
    const planId = await makePlan(s, await makeEnv(s, 'pending'), 'applying');
    const envId = await makeEnv(s, 'provisioning');
    await run((tx) =>
      svc.environment(tx, {
        organizationId: s.organizationId,
        environmentId: envId,
        to: 'ready',
        patch: { lastAppliedPlanId: planId, currentCommitSha: sha('2'), endpoints: [] },
        event: { operationId: newId() },
      }),
    );
    expect(await eventTypes(envId)).toEqual(['environment.status_changed', 'environment.ready']);
    const ready = await td.db.domainEvent.findFirstOrThrow({
      where: { environmentId: envId, type: 'environment.ready' },
    });
    expect(ready.data).toMatchObject({ environmentId: envId, planId, commitSha: sha('2'), endpoints: [] });
    expect((await envRow(envId)).status).toBe('ready');
  });

  it('T-EVT-01 emits failed, needs_intervention and deleted events', async () => {
    const s = await fresh();
    const failedEnv = await makeEnv(s, 'provisioning');
    await run((tx) =>
      svc.environment(tx, {
        organizationId: s.organizationId,
        environmentId: failedEnv,
        to: 'failed',
        event: { operationId: newId(), failureCode: 'TF_APPLY_FAILED' },
      }),
    );
    expect(await eventTypes(failedEnv)).toEqual(['environment.status_changed', 'environment.failed']);

    const stuck = await makeEnv(s, 'updating');
    await run((tx) =>
      svc.environment(tx, {
        organizationId: s.organizationId,
        environmentId: stuck,
        to: 'needs_intervention',
        event: { reason: 'reconcile undetermined' },
      }),
    );
    expect(await eventTypes(stuck)).toEqual(['environment.status_changed', 'environment.needs_intervention']);
    expect((await envRow(stuck)).needsInterventionReason).toBe('reconcile undetermined');

    const gone = await makeEnv(s, 'pending');
    await run((tx) =>
      svc.environment(tx, { organizationId: s.organizationId, environmentId: gone, to: 'deleted' }),
    );
    expect(await eventTypes(gone)).toEqual(['environment.status_changed', 'environment.deleted']);
    const row = await envRow(gone);
    expect(row.deletedAt).not.toBeNull();
    expect(row.nameKey).toBe(`${row.name}~${row.id}`);
  });

  it('T-EVT-01 a rollback leaves no event, no outbox row, no operation and no status change', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'pending');
    const planId = await makePlan(s, envId, 'compiled');
    const eventsBefore = await eventCount(s.organizationId);
    const err = await run(async (tx) => {
      await svc.environment(tx, {
        organizationId: s.organizationId,
        environmentId: envId,
        to: 'provisioning',
      });
      await svc.plan(tx, { organizationId: s.organizationId, planId, to: 'preparing' });
      await svc.claimEnvironmentMutex(tx, {
        organizationId: s.organizationId,
        environmentId: envId,
        operation: { type: 'prepare', requestedBy: 'system:test', planId },
      });
      throw rollback;
    }).catch((e: unknown) => e);
    expect(err).toBe(rollback);
    expect(await eventCount(s.organizationId)).toBe(eventsBefore);
    expect(await outboxCount(s.organizationId)).toBe(0);
    expect(await opRows(envId)).toHaveLength(0);
    const env = await envRow(envId);
    expect(env).toMatchObject({ status: 'pending', version: 1, activeOperationId: null });
    expect((await planRow(planId)).status).toBe('compiled');
  });

  it('throws VERSION_CONFLICT on a stale expectedVersion and changes nothing; every update bumps the version', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'pending');
    const stale = run((tx) =>
      svc.environment(tx, {
        organizationId: s.organizationId,
        environmentId: envId,
        expectedVersion: 7,
        to: 'provisioning',
      }),
    );
    expect(await errorOf(stale)).toBe('VERSION_CONFLICT');
    expect(await envRow(envId)).toMatchObject({ status: 'pending', version: 1 });
    expect(await eventTypes(envId)).toEqual([]);
    await run((tx) =>
      svc.environment(tx, {
        organizationId: s.organizationId,
        environmentId: envId,
        expectedVersion: 1,
        to: 'provisioning',
      }),
    );
    expect((await envRow(envId)).version).toBe(2);
  });

  it('refuses an undefined transition without changes', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'ready');
    const code = await errorOf(
      run((tx) =>
        svc.environment(tx, { organizationId: s.organizationId, environmentId: envId, to: 'pending' }),
      ),
    );
    expect(code).toBe('INTERNAL');
    expect(await envRow(envId)).toMatchObject({ status: 'ready', version: 1 });
    expect(await eventTypes(envId)).toEqual([]);
  });
});

describe('plans and approvals', () => {
  it('T-EVT-01 a terminal plan releases open_plan_id; awaiting_approval emits its specific event', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'pending');
    const planId = await makePlan(s, envId, 'preparing', true);
    await td.db.environment.update({ where: { id: envId }, data: { openPlanId: planId } });
    await run((tx) => svc.plan(tx, { organizationId: s.organizationId, planId, to: 'awaiting_approval' }));
    expect(await eventTypes(envId)).toEqual(['plan.status_changed', 'plan.awaiting_approval']);
    expect((await envRow(envId)).openPlanId).toBe(planId);
    const approvalId = await makeApproval(s, planId);
    await run((tx) =>
      svc.plan(tx, { organizationId: s.organizationId, planId, to: 'cancelled', reason: 'user' }),
    );
    expect((await envRow(envId)).openPlanId).toBeNull();
    expect((await td.db.approval.findUniqueOrThrow({ where: { id: approvalId } })).status).toBe(
      'invalidated',
    );
    expect(await eventTypes(envId)).toEqual([
      'plan.status_changed',
      'plan.awaiting_approval',
      'plan.status_changed',
      'approval.status_changed',
    ]);
  });

  it('claimOpenPlan supersedes the open plan and invalidates its active approvals', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'pending');
    const oldPlan = await makePlan(s, envId, 'awaiting_approval', true);
    const approvalId = await makeApproval(s, oldPlan);
    await td.db.environment.update({ where: { id: envId }, data: { openPlanId: oldPlan } });
    const newPlan = await makePlan(s, envId, 'compiled');
    const result = await run((tx) =>
      svc.claimOpenPlan(tx, { organizationId: s.organizationId, environmentId: envId, planId: newPlan }),
    );
    expect(result).toEqual({ supersededPlanId: oldPlan });
    expect(await planRow(oldPlan)).toMatchObject({ status: 'superseded', supersededByPlanId: newPlan });
    expect((await td.db.approval.findUniqueOrThrow({ where: { id: approvalId } })).status).toBe(
      'invalidated',
    );
    expect((await envRow(envId)).openPlanId).toBe(newPlan);
  });

  it('claimOpenPlan throws ENVIRONMENT_BUSY while the open plan is applying and changes nothing', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'ready');
    const applying = await makePlan(s, envId, 'applying');
    await td.db.environment.update({ where: { id: envId }, data: { openPlanId: applying } });
    const newPlan = await makePlan(s, envId, 'compiled');
    const code = await errorOf(
      run((tx) =>
        svc.claimOpenPlan(tx, { organizationId: s.organizationId, environmentId: envId, planId: newPlan }),
      ),
    );
    expect(code).toBe('ENVIRONMENT_BUSY');
    expect((await planRow(applying)).status).toBe('applying');
    expect((await envRow(envId)).openPlanId).toBe(applying);
  });

  it('approval transitions set their columns and emit approval.status_changed once', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'pending');
    const planId = await makePlan(s, envId, 'approved', true);
    const approvalId = await makeApproval(s, planId);
    const opId = newId();
    expect(
      await errorOf(
        run((tx) => svc.approval(tx, { organizationId: s.organizationId, approvalId, to: 'consumed' })),
      ),
    ).toBe('INTERNAL');
    await run((tx) =>
      svc.approval(tx, {
        organizationId: s.organizationId,
        approvalId,
        to: 'consumed',
        consumedByOperationId: opId,
      }),
    );
    const row = await td.db.approval.findUniqueOrThrow({ where: { id: approvalId } });
    expect(row).toMatchObject({ status: 'consumed', consumedByOperationId: opId });
    expect(row.consumedAt).not.toBeNull();
    expect(await eventTypes(envId)).toEqual(['approval.status_changed']);
    expect(
      await errorOf(
        run((tx) => svc.approval(tx, { organizationId: s.organizationId, approvalId, to: 'revoked' })),
      ),
    ).toBe('INTERNAL');
  });
});

describe('operation transitions', () => {
  it('T-EVT-01 operations emit only their specific events and release the mutex only for the holder', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'pending');
    const holder = await makeOp(s, envId, 'prepare', 'running', { phase: 'plan' });
    await td.db.environment.update({ where: { id: envId }, data: { activeOperationId: holder } });
    // A different operation ending must not release the holder's mutex.
    const other = await makeOp(s, envId, 'reconcile', 'running');
    await run((tx) =>
      svc.operation(tx, { organizationId: s.organizationId, operationId: other, to: 'succeeded' }),
    );
    expect((await envRow(envId)).activeOperationId).toBe(holder);

    const versionBefore = (await envRow(envId)).version;
    await run((tx) =>
      svc.operation(tx, {
        organizationId: s.organizationId,
        operationId: holder,
        to: 'succeeded',
        result: { ok: true },
      }),
    );
    const env = await envRow(envId);
    expect(env.activeOperationId).toBeNull();
    expect(env.version).toBe(versionBefore + 1);
    const types = await eventTypes(envId);
    expect(types).toEqual(['operation.succeeded', 'operation.succeeded']);
    expect(types.some((t) => t === 'operation.status_changed')).toBe(false);
    expect(await td.db.operation.findUniqueOrThrow({ where: { id: holder } })).toMatchObject({
      status: 'succeeded',
      result: { ok: true },
    });
  });

  it('records phase changes, retry scheduling and failures with their events', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'pending');
    const opId = await makeOp(s, envId, 'prepare', 'running', { phase: 'fetch_source' });
    await run((tx) =>
      svc.operation(tx, {
        organizationId: s.organizationId,
        operationId: opId,
        to: 'running',
        phase: 'build',
      }),
    );
    await run((tx) =>
      svc.operation(tx, {
        organizationId: s.organizationId,
        operationId: opId,
        to: 'retry_wait',
        failure: { code: 'BUILD_TIMEOUT', class: 'retryable' },
        nextAttemptAt: new Date('2027-06-01T00:05:00Z'),
      }),
    );
    expect(
      await errorOf(
        run((tx) => svc.operation(tx, { organizationId: s.organizationId, operationId: opId, to: 'failed' })),
      ),
    ).toBe('INTERNAL');
    await run((tx) =>
      svc.operation(tx, { organizationId: s.organizationId, operationId: opId, to: 'queued' }),
    );
    expect(await eventTypes(envId)).toEqual([
      'operation.phase_changed',
      'operation.retry_scheduled',
      'operation.queued',
    ]);
    expect(await td.db.operation.findUniqueOrThrow({ where: { id: opId } })).toMatchObject({
      status: 'queued',
      phase: 'build',
      failureCode: 'BUILD_TIMEOUT',
    });
  });

  it('T-EVT-01 a rollback of a terminal operation persists nothing', async () => {
    const s = await fresh();
    const envId = await makeEnv(s, 'pending');
    const opId = await makeOp(s, envId, 'prepare', 'running');
    await td.db.environment.update({ where: { id: envId }, data: { activeOperationId: opId } });
    const eventsBefore = await eventCount(s.organizationId);
    const err = await run(async (tx) => {
      await svc.operation(tx, {
        organizationId: s.organizationId,
        operationId: opId,
        to: 'failed',
        failure: { code: 'INTERNAL_WORKER_ERROR', class: 'non_retryable' },
      });
      throw rollback;
    }).catch((e: unknown) => e);
    expect(err).toBe(rollback);
    expect(await eventCount(s.organizationId)).toBe(eventsBefore);
    expect((await td.db.operation.findUniqueOrThrow({ where: { id: opId } })).status).toBe('running');
    expect((await envRow(envId)).activeOperationId).toBe(opId);
  });
});

describe('onOperationTerminal', () => {
  async function end(s: Seed, opId: string, to: 'succeeded' | 'outcome_unknown' | 'failed'): Promise<void> {
    await run((tx) =>
      svc.operation(tx, {
        organizationId: s.organizationId,
        operationId: opId,
        to,
        ...(to === 'failed'
          ? { failure: { code: 'INTERNAL_WORKER_ERROR', class: 'non_retryable' as const } }
          : {}),
      }),
    );
  }

  async function withActiveOp(
    s: Seed,
    status: EnvStatus,
    type: OpType,
    o: Parameters<typeof makeEnv>[2] = {},
  ) {
    const envId = await makeEnv(s, status, o);
    const opId = await makeOp(s, envId, type, 'running');
    await td.db.environment.update({ where: { id: envId }, data: { activeOperationId: opId } });
    return { envId, opId };
  }

  it('delete intent, pending, no resources, never applied: environment deleted and open plan superseded', async () => {
    const s = await fresh();
    const { envId, opId } = await withActiveOp(s, 'pending', 'prepare', {
      deleteRequestedAt: new Date('2027-06-01T00:00:00Z'),
      deleteReason: 'manual',
    });
    const planId = await makePlan(s, envId, 'compiled');
    await td.db.environment.update({ where: { id: envId }, data: { openPlanId: planId } });
    await end(s, opId, 'succeeded');
    const env = await envRow(envId);
    expect(env).toMatchObject({ status: 'deleted', openPlanId: null, activeOperationId: null });
    expect((await planRow(planId)).status).toBe('superseded');
    expect(await opRows(envId)).toHaveLength(1);
    expect(await eventTypes(envId)).toContain('environment.deleted');
  });

  it('delete intent with resources queues a destroy operation and an outbox row', async () => {
    const s = await fresh();
    const { envId, opId } = await withActiveOp(s, 'ready', 'apply', {
      deleteRequestedAt: new Date('2027-06-01T00:00:00Z'),
      deleteReason: 'ttl',
    });
    await td.db.resource.create({
      data: {
        id: newId(),
        organizationId: s.organizationId,
        environmentId: envId,
        address: 'a.b',
        resourceType: 'x',
        status: 'present',
      },
    });
    await end(s, opId, 'succeeded');
    const destroy = (await opRows(envId)).find((o) => o.type === 'destroy');
    expect(destroy).toMatchObject({ status: 'queued', reason: 'ttl', maxAttempts: 4 });
    expect(await outboxCount(s.organizationId)).toBe(1);
    expect((await envRow(envId)).activeOperationId).toBe(destroy?.id);
  });

  it('delete intent on a failed, never-applied environment queues destroy (owner decision, not deleted)', async () => {
    const s = await fresh();
    const { envId, opId } = await withActiveOp(s, 'failed', 'apply', {
      deleteRequestedAt: new Date('2027-06-01T00:00:00Z'),
      deleteReason: 'manual',
    });
    await end(s, opId, 'failed');
    expect((await envRow(envId)).status).toBe('deleting');
    expect((await opRows(envId)).filter((o) => o.type === 'destroy')).toHaveLength(1);
  });

  it('delete intent on needs_intervention does nothing, so a failed destroy cannot loop', async () => {
    const s = await fresh();
    const { envId, opId } = await withActiveOp(s, 'needs_intervention', 'destroy', {
      deleteRequestedAt: new Date('2027-06-01T00:00:00Z'),
      deleteReason: 'manual',
    });
    await end(s, opId, 'failed');
    expect(await opRows(envId)).toHaveLength(1);
    expect(await outboxCount(s.organizationId)).toBe(0);
    expect((await envRow(envId)).activeOperationId).toBeNull();
  });

  it('apply ending outcome_unknown queues a reconcile operation', async () => {
    const s = await fresh();
    const { envId, opId } = await withActiveOp(s, 'provisioning', 'apply');
    await end(s, opId, 'outcome_unknown');
    const reconcile = (await opRows(envId)).find((o) => o.type === 'reconcile');
    expect(reconcile).toMatchObject({ status: 'queued', maxAttempts: 3 });
    expect(await outboxCount(s.organizationId)).toBe(1);
    expect((await envRow(envId)).activeOperationId).toBe(reconcile?.id);
  });

  it('does nothing for a normal success without intent', async () => {
    const s = await fresh();
    const { envId, opId } = await withActiveOp(s, 'ready', 'apply');
    await end(s, opId, 'succeeded');
    expect(await opRows(envId)).toHaveLength(1);
    expect(await outboxCount(s.organizationId)).toBe(0);
  });
});
