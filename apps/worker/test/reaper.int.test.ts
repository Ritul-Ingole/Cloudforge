import { newId } from '@cloudforge/core';
import { acquireOperationLease, fencedUpdateOperation, LeaseLostError } from '@cloudforge/db';
import type { OperationRow } from '@cloudforge/db';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createConsumer } from '../src/consumer/loop.js';
import type { OperationHandler } from '../src/consumer/context.js';
import { runConsistencyChecks } from '../src/reaper/consistency.js';
import { reapExpiredLeases } from '../src/reaper/reaper.js';
import { createHarness, drained, until } from './helpers.js';

const h = await createHarness();
afterAll(() => h.close());
beforeEach(() => {
  h.resetQueue();
  h.clock.set(new Date());
});

const reap = () => reapExpiredLeases({ db: h.db, clock: h.clock, logger: h.deps.logger });
const check = () => runConsistencyChecks({ db: h.db, clock: h.clock, logger: h.deps.logger });

type Seeded = Awaited<ReturnType<typeof h.seedOperation>>;

/** An operation that is running with a lease that expired `expiredSecondsAgo` seconds ago. */
async function seedRunning(
  o: {
    type?: OperationRow['type'];
    status?: 'running' | 'cancel_requested';
    phase?: string | null;
    attemptCount?: number;
    maxAttempts?: number;
    expiredSecondsAgo?: number;
  } = {},
): Promise<Seeded> {
  const s = await h.seedOperation({
    type: o.type ?? 'prepare',
    status: o.status ?? 'running',
    attemptCount: o.attemptCount ?? 1,
    maxAttempts: o.maxAttempts ?? 3,
  });
  await h.td.db.operation.update({
    where: { id: s.operationId },
    data: {
      phase: o.phase ?? null,
      fencingToken: 1n,
      leaseOwner: 'dead-worker',
      leaseExpiresAt: new Date(Date.now() - (o.expiredSecondsAgo ?? 200) * 1000),
    },
  });
  await h.td.db.operationAttempt.create({
    data: {
      id: newId(),
      organizationId: s.organizationId,
      operationId: s.operationId,
      attemptNumber: o.attemptCount ?? 1,
      workerId: 'dead-worker',
      fencingToken: 1n,
    },
  });
  return s;
}

describe('lease reaper', () => {
  it('FI-02 a worker that stops heartbeating is reaped after 121 s: requeued with a higher token, and the old token cannot write', async () => {
    const s = await h.seedOperation({ type: 'prepare', maxAttempts: 3 });
    let started = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const crashing: OperationHandler = async (ctx) => {
      await ctx.setPhase('fetch_source');
      started = true;
      await gate; // the worker "crashes": no heartbeat, no outcome
      return { kind: 'succeeded', result: {} };
    };
    await h.queue.send([{ id: 'm', body: h.messageBody(s) }]);
    const first = createConsumer(
      { ...h.deps, timing: { ...h.deps.timing, heartbeatMs: 3_600_000 } }, // the heartbeat never fires
      { prepare: crashing },
    );
    first.start();
    await until(() => Promise.resolve(started));
    const leased = await h.operation(s.operationId);
    expect([leased.status, leased.fencingToken, leased.attemptCount]).toEqual(['running', 1n, 1]);

    // Not yet: the lease is 90 s old and the reaper waits 30 s more.
    h.clock.set(new Date(Date.now() + 119_000));
    expect(await reap()).toEqual({ requeued: 0, unknown: 0, failed: 0, cancelled: 0 });
    h.clock.set(new Date(Date.now() + 121_000));
    expect(await reap()).toEqual({ requeued: 1, unknown: 0, failed: 0, cancelled: 0 });

    const reaped = await h.operation(s.operationId);
    expect([reaped.status, reaped.fencingToken, reaped.leaseOwner]).toEqual(['queued', 2n, null]);
    const [lost] = await h.attempts(s.operationId);
    expect([lost?.outcome, lost?.failureCode]).toEqual(['lease_lost', 'LEASE_LOST']);
    expect(await h.outbox(s.operationId)).toHaveLength(1);

    // The zombie wakes up: its fenced writes fail and its outcome is not recorded.
    const stale = { id: s.operationId, organizationId: s.organizationId, fencingToken: 1n };
    await expect(
      h.db.withTransaction((tx) => fencedUpdateOperation(tx, stale, { phase: 'zombie' })),
    ).rejects.toBeInstanceOf(LeaseLostError);
    release();
    await first.stop({ graceSeconds: 2 });
    expect((await h.operation(s.operationId)).status).toBe('queued');

    // A new worker takes the operation with a higher token.
    h.clock.set(new Date());
    await h.queue.send([{ id: 'm2', body: h.messageBody(s) }]);
    const second = createConsumer(h.deps, {
      prepare: () => Promise.resolve({ kind: 'succeeded', result: {} }),
    });
    second.start();
    try {
      await until(async () => (await h.operation(s.operationId)).status === 'succeeded');
    } finally {
      await second.stop({ graceSeconds: 2 });
    }
    const attempts = await h.attempts(s.operationId);
    expect(attempts.map((a) => [a.attemptNumber, a.outcome, a.fencingToken])).toEqual([
      [1, 'lease_lost', 1n],
      [2, 'succeeded', 3n],
    ]);
    expect(await h.events(s.operationId, 'operation.started')).toHaveLength(1);
  });

  it('an expired lease in an unsafe phase becomes outcome_unknown and the apply gets a reconcile operation', async () => {
    const s = await seedRunning({ type: 'apply', phase: 'provision' });
    expect(await reap()).toEqual({ requeued: 0, unknown: 1, failed: 0, cancelled: 0 });
    const op = await h.operation(s.operationId);
    expect([op.status, op.failureCode, op.failureClass, op.fencingToken]).toEqual([
      'outcome_unknown',
      'TF_OUTCOME_UNKNOWN',
      'uncertain',
      2n,
    ]);
    expect((await h.attempts(s.operationId))[0]?.outcome).toBe('lease_lost');
    const env = await h.environment(s.environmentId);
    const reconcile = await h.td.db.operation.findFirstOrThrow({
      where: { environmentId: s.environmentId, type: 'reconcile' },
    });
    expect([env.activeOperationId, reconcile.status]).toEqual([reconcile.id, 'queued']);
    expect(await h.outbox(reconcile.id)).toHaveLength(1);
  });

  it('a destroy that lost its lease in the destroy phase becomes outcome_unknown', async () => {
    const s = await seedRunning({ type: 'destroy', phase: 'destroy', maxAttempts: 4 });
    expect((await reap()).unknown).toBe(1);
    expect((await h.operation(s.operationId)).status).toBe('outcome_unknown');
  });

  it('an apply that lost its lease after provision is a safe phase and is requeued', async () => {
    const s = await seedRunning({ type: 'apply', phase: 'verify_health', maxAttempts: 3 });
    expect(await reap()).toEqual({ requeued: 1, unknown: 0, failed: 0, cancelled: 0 });
    expect((await h.operation(s.operationId)).status).toBe('queued');
  });

  it('an expired lease with no attempts left fails with INTERNAL_WORKER_ERROR and releases the mutex', async () => {
    const s = await seedRunning({ phase: 'build', attemptCount: 3, maxAttempts: 3 });
    expect(await reap()).toEqual({ requeued: 0, unknown: 0, failed: 1, cancelled: 0 });
    const op = await h.operation(s.operationId);
    expect([op.status, op.failureCode, op.fencingToken]).toEqual(['failed', 'INTERNAL_WORKER_ERROR', 2n]);
    expect((await h.environment(s.environmentId)).activeOperationId).toBeNull();
  });

  it('cancel_requested with an expired lease in a safe phase becomes cancelled', async () => {
    const s = await seedRunning({ status: 'cancel_requested', phase: 'build' });
    expect(await reap()).toEqual({ requeued: 0, unknown: 0, failed: 0, cancelled: 1 });
    expect((await h.operation(s.operationId)).status).toBe('cancelled');
    expect((await h.environment(s.environmentId)).activeOperationId).toBeNull();
  });

  it('cancel_requested with an expired lease in an unsafe phase becomes outcome_unknown', async () => {
    const s = await seedRunning({ type: 'apply', status: 'cancel_requested', phase: 'provision' });
    expect((await reap()).unknown).toBe(1);
    expect((await h.operation(s.operationId)).status).toBe('outcome_unknown');
  });

  it('leaves a lease alone until it expired more than 30 s ago, by the injected clock', async () => {
    const s = await seedRunning({ expiredSecondsAgo: 20 });
    expect(await reap()).toEqual({ requeued: 0, unknown: 0, failed: 0, cancelled: 0 });
    h.clock.set(new Date(Date.now() + 15_000)); // now 35 s past the expiry
    expect((await reap()).requeued).toBe(1);
    expect((await h.operation(s.operationId)).status).toBe('queued');
  });

  it('takes at most 20 operations per run', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 22; i += 1) ids.push((await seedRunning({ phase: 'build' })).operationId);
    const first = await reap();
    const second = await reap();
    expect(first.requeued + second.requeued).toBeGreaterThanOrEqual(22);
    expect(first.requeued).toBeLessThanOrEqual(20);
    expect(await h.td.db.operation.count({ where: { id: { in: ids }, status: 'running' } })).toBe(0);
  });

  it('never touches an operation whose lease is still valid', async () => {
    const s = await h.seedOperation({ status: 'queued' });
    const lease = await acquireOperationLease(h.db, {
      operationId: s.operationId,
      organizationId: s.organizationId,
      workerId: 'alive',
    });
    expect(lease?.fencingToken).toBe(1n);
    expect(await reap()).toEqual({ requeued: 0, unknown: 0, failed: 0, cancelled: 0 });
    expect((await h.operation(s.operationId)).status).toBe('running');
  });
});

describe('consistency checks', () => {
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) =>
    h.td.db.$executeRaw(strings, ...values);

  it('clears an active_operation_id that points at a finished or missing operation and bumps the version', async () => {
    const finished = await h.seedOperation({ status: 'succeeded' });
    const missing = await h.seedOperation();
    await h.td.db.environment.update({
      where: { id: missing.environmentId },
      data: { activeOperationId: newId() },
    });
    const running = await seedRunning({ expiredSecondsAgo: -300 });
    const before = await h.environment(finished.environmentId);

    const result = await check();
    expect(result.operationMutexRepairs).toBeGreaterThanOrEqual(2);
    const after = await h.environment(finished.environmentId);
    expect([after.activeOperationId, after.version]).toEqual([null, before.version + 1]);
    expect((await h.environment(missing.environmentId)).activeOperationId).toBeNull();
    // A live operation keeps its mutex.
    expect((await h.environment(running.environmentId)).activeOperationId).toBe(running.operationId);
  });

  it('clears an open_plan_id that points at a terminal or missing plan, and keeps an open one', async () => {
    const s = await h.seedOperation();
    const revisionId = newId();
    const specId = (await h.environment(s.environmentId)).specId;
    await h.td.db.specRevision.create({
      data: {
        id: revisionId,
        organizationId: s.organizationId,
        specId,
        revision: 1,
        source: 'manual',
        contentYaml: 'version: 1',
        normalized: {},
        specDigest: 'a'.repeat(64),
        schemaVersion: 'v1',
      },
    });
    const makePlan = async (status: 'superseded' | 'awaiting_approval') => {
      const id = newId();
      await h.td.db.plan.create({
        data: {
          id,
          organizationId: s.organizationId,
          environmentId: s.environmentId,
          specRevisionId: revisionId,
          action: 'create',
          status,
          commitSha: '1'.repeat(40),
          planningProfile: 'balanced',
          compilerVersion: '1.0.0',
          catalogVersion: 'c1',
          policyVersion: 'p1',
          pricingVersion: 'pr1',
          document: {},
          costHourlyUsd: '0.5',
          costStatus: 'exact',
        },
      });
      return id;
    };
    const terminal = await makePlan('superseded');
    const open = await makePlan('awaiting_approval');
    const other = await h.seedOperation();
    await h.td.db.environment.update({ where: { id: s.environmentId }, data: { openPlanId: terminal } });
    await h.td.db.environment.update({ where: { id: other.environmentId }, data: { openPlanId: newId() } });

    const first = await check();
    expect(first.planMutexRepairs).toBeGreaterThanOrEqual(2);
    expect((await h.environment(s.environmentId)).openPlanId).toBeNull();
    expect((await h.environment(other.environmentId)).openPlanId).toBeNull();

    await h.td.db.environment.update({ where: { id: s.environmentId }, data: { openPlanId: open } });
    await check();
    expect((await h.environment(s.environmentId)).openPlanId).toBe(open);
  });

  it('adds an outbox row for a queued operation untouched for 5 minutes, once', async () => {
    const s = await h.seedOperation({ status: 'queued' });
    await sql`UPDATE operations SET updated_at = now() - interval '6 minutes' WHERE id = ${s.operationId}::uuid`;
    expect(await h.outbox(s.operationId)).toHaveLength(0);

    const first = await check();
    expect(first.requeued).toBeGreaterThanOrEqual(1);
    expect(await h.outbox(s.operationId)).toHaveLength(1);
    // The unpublished row now exists, and updated_at moved: the next run adds nothing.
    await check();
    expect(await h.outbox(s.operationId)).toHaveLength(1);
  });

  it('does not requeue recent operations, ones with an unpublished row, deferred ones, or non-queued ones', async () => {
    const recent = await h.seedOperation({ status: 'queued' });
    const withRow = await h.seedOperation({ status: 'queued' });
    const deferred = await h.seedOperation({
      status: 'queued',
      nextAttemptAt: new Date(Date.now() + 600_000),
    });
    const running = await h.seedOperation({ status: 'running' });
    await h.td.db.outboxMessage.create({
      data: {
        id: newId(),
        organizationId: withRow.organizationId,
        topic: 'operations',
        messageType: 'operation.execute',
        payload: { operationId: withRow.operationId },
      },
    });
    for (const s of [withRow, deferred, running]) {
      await sql`UPDATE operations SET updated_at = now() - interval '6 minutes' WHERE id = ${s.operationId}::uuid`;
    }
    await check();
    expect(await h.outbox(recent.operationId)).toHaveLength(0);
    expect(await h.outbox(withRow.operationId)).toHaveLength(1);
    expect(await h.outbox(deferred.operationId)).toHaveLength(0);
    expect(await h.outbox(running.operationId)).toHaveLength(0);
  });

  it('a queued operation whose outbox row was published long ago is requeued', async () => {
    const s = await h.seedOperation({ status: 'queued' });
    await h.td.db.outboxMessage.create({
      data: {
        id: newId(),
        organizationId: s.organizationId,
        topic: 'operations',
        messageType: 'operation.execute',
        payload: { operationId: s.operationId },
        publishedAt: new Date(),
      },
    });
    await sql`UPDATE operations SET updated_at = now() - interval '6 minutes' WHERE id = ${s.operationId}::uuid`;
    await check();
    expect(await h.outbox(s.operationId)).toHaveLength(2);
    expect(drained(h.queue)).toBe(true);
  });
});
