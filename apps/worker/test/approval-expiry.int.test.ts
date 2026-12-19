import { PlanDtoSchema, DEFAULT_ORG_POLICY } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { approvalExpiryJob } from '../src/scheduler/jobs/approval-expiry.js';
import { planExpiryJob } from '../src/scheduler/jobs/plan-expiry.js';
import { SCHEDULED_JOBS } from '../src/scheduler/registry.js';
import { setupLifecycle } from './api-harness.js';
import { createHarness } from './helpers.js';

const lc = await setupLifecycle('wk-apr');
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

beforeEach(() => {
  h.clock.set(new Date());
});
afterAll(async () => {
  await h.close();
  await r.close();
});

const HOUR = 3_600_000;
const DIGEST = 'a'.repeat(64);
const planRow = (id: string) => db.plan.findUniqueOrThrow({ where: { id } });
const approvalRow = (id: string) => db.approval.findUniqueOrThrow({ where: { id } });
const run = (job: typeof approvalExpiryJob) =>
  job.run({
    deps: h.deps,
    signal: new AbortController().signal,
    now: () => h.clock.now(),
    logger: h.deps.logger,
  });

type Seed = { planId: string; envId: string; executionPlanId: string; approvalId: string | null };

/** A plan in `awaiting_approval`, optionally approved through the API (without queuing an apply). */
async function seed(o: { executionExpiresInMs?: number; approved?: boolean; ttlMinutes?: number } = {}) {
  const { envId } = await lc.simEnvironment();
  const created = await t.developer.agent.call('post', r.orgPath(`/environments/${envId}/plans`), {
    commitSha: 'e'.repeat(40),
    prepare: false,
  });
  const planId = PlanDtoSchema.parse(created.body).id;
  const executionPlanId = newId();
  await db.executionPlan.create({
    data: {
      id: executionPlanId,
      organizationId: t.org.id,
      planId,
      operationId: newId(),
      status: 'accepted',
      targetKind: 'simulated',
      executionPlanDigest: DIGEST,
      changeSummary: {},
      conformance: {},
      policyResult: [],
      imageDigests: {},
      expiresAt: new Date(Date.now() + (o.executionExpiresInMs ?? 24 * HOUR)),
    },
  });
  await db.plan.update({
    where: { id: planId },
    data: { status: 'awaiting_approval', executionPlanId, costHourlyUsd: '0.04', costStatus: 'estimated' },
  });
  let approvalId: string | null = null;
  if (o.approved === true) {
    const res = await t.developer.agent.call('post', r.orgPath(`/plans/${planId}/approvals`), {
      executionPlanDigest: DIGEST,
      acknowledgedCostUsdPerHour: '1',
      applyImmediately: false,
      expiresInMinutes: o.ttlMinutes ?? 60,
    });
    expect(res.status).toBe(201);
    approvalId = (res.body as { approval: { id: string } }).approval.id;
  }
  return { planId, envId, executionPlanId, approvalId } satisfies Seed;
}

describe('approval-expiry job', () => {
  it('is registered every 60 seconds', () => {
    expect(SCHEDULED_JOBS.find((j) => j.name === 'approval-expiry')?.intervalMs).toBe(60_000);
  });

  it('expires an approval past its time by the injected clock and puts a fresh plan back to awaiting_approval', async () => {
    const s = await seed({ approved: true, ttlMinutes: 5 });
    expect(await run(approvalExpiryJob)).toMatchObject({ failed: 0 });
    expect((await approvalRow(s.approvalId ?? '')).status).toBe('active');
    expect((await planRow(s.planId)).status).toBe('approved');

    h.clock.set(new Date(Date.now() + 6 * 60_000));
    const result = await run(approvalExpiryJob);
    expect(result['expired']).toBeGreaterThanOrEqual(1);
    expect((await approvalRow(s.approvalId ?? '')).status).toBe('expired');
    expect(await planRow(s.planId)).toMatchObject({ status: 'awaiting_approval' });
    const events = await db.domainEvent.findMany({
      where: { subjectId: s.approvalId ?? '', type: 'approval.status_changed' },
    });
    expect(events.map((e) => (e.data as { to: string }).to)).toEqual(['expired']);
  });

  it('expires the plan too when its execution plan is no longer fresh', async () => {
    const s = await seed({ approved: true, ttlMinutes: 5, executionExpiresInMs: 10 * 60_000 });
    h.clock.set(new Date(Date.now() + 11 * 60_000));
    await run(approvalExpiryJob);
    expect((await approvalRow(s.approvalId ?? '')).status).toBe('expired');
    expect((await planRow(s.planId)).status).toBe('expired');
    expect((await db.environment.findUniqueOrThrow({ where: { id: s.envId } })).openPlanId).toBeNull();
  });

  it('leaves revoked approvals and plans that moved on alone, and is idempotent', async () => {
    const moved = await seed({ approved: true, ttlMinutes: 5 });
    await db.plan.update({ where: { id: moved.planId }, data: { status: 'applying' } });
    const revoked = await seed({ approved: true, ttlMinutes: 5 });
    expect(
      (await t.developer.agent.call('delete', r.orgPath(`/approvals/${revoked.approvalId ?? ''}`))).status,
    ).toBe(200);

    h.clock.set(new Date(Date.now() + 6 * 60_000));
    await run(approvalExpiryJob);
    expect((await approvalRow(moved.approvalId ?? '')).status).toBe('expired');
    expect((await planRow(moved.planId)).status).toBe('applying');
    expect((await approvalRow(revoked.approvalId ?? '')).status).toBe('revoked');
    expect(await run(approvalExpiryJob)).toMatchObject({ expired: 0, failed: 0 });
  });
});

describe('plan-expiry job', () => {
  it('is registered every 5 minutes', () => {
    expect(SCHEDULED_JOBS.find((j) => j.name === 'plan-expiry')?.intervalMs).toBe(300_000);
  });

  it('expires awaiting_approval and approved plans whose execution plan expired, and invalidates their approvals', async () => {
    const waiting = await seed({ executionExpiresInMs: 10 * 60_000 });
    const approved = await seed({ approved: true, executionExpiresInMs: 10 * 60_000 });
    const fresh = await seed({ approved: true });
    const freshWaiting = await seed();

    h.clock.set(new Date(Date.now() + 11 * 60_000));
    const result = await run(planExpiryJob);
    expect(result['expired']).toBeGreaterThanOrEqual(2);

    expect(await planRow(waiting.planId)).toMatchObject({
      status: 'expired',
      statusReason: 'execution_plan_expired',
    });
    expect(await planRow(approved.planId)).toMatchObject({ status: 'expired' });
    expect(await approvalRow(approved.approvalId ?? '')).toMatchObject({
      status: 'invalidated',
      invalidatedReason: 'plan_expired',
    });
    expect((await planRow(fresh.planId)).status).toBe('approved');
    expect((await approvalRow(fresh.approvalId ?? '')).status).toBe('active');
    expect((await planRow(freshWaiting.planId)).status).toBe('awaiting_approval');
  });

  it('does not touch plans in other statuses, and a second run changes nothing', async () => {
    const applying = await seed({ executionExpiresInMs: 10 * 60_000 });
    await db.plan.update({ where: { id: applying.planId }, data: { status: 'applying' } });
    h.clock.set(new Date(Date.now() + 11 * 60_000));
    await run(planExpiryJob);
    expect((await planRow(applying.planId)).status).toBe('applying');
    expect(await run(planExpiryJob)).toMatchObject({ expired: 0, failed: 0 });
  });
});
