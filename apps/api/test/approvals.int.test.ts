import { bindingDigest } from '@cloudforge/application';
import type { ApprovalBinding } from '@cloudforge/application';
import {
  ApprovalDtoSchema,
  ApprovePlanResponseSchema,
  DEFAULT_ORG_POLICY,
  ErrorEnvelopeSchema,
  PlanDtoSchema,
} from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { registeredRoutes } from '../src/http/route.js';
import { classifyRequest } from '../src/middleware/rate-limit.js';
import { setupLifecycle } from './helpers/lifecycle.js';

const lc = await setupLifecycle('apr');
const { r, t, db } = lc;

afterAll(async () => {
  await r.close();
});

const COMMIT = 'd'.repeat(40);
const DIGEST = 'a'.repeat(64);
const policyRow = () => db.orgPolicy.findUniqueOrThrow({ where: { organizationId: t.org.id } });
const setPolicy = async (patch: Record<string, unknown>) => {
  const row = await policyRow();
  await db.orgPolicy.update({
    where: { organizationId: t.org.id },
    data: {
      settings: {
        ...DEFAULT_ORG_POLICY,
        ...(row.settings as Record<string, unknown>),
        quotas: { maxActiveEnvironments: { simulated: 500, local_docker: 500, aws: 500 } },
        ...patch,
      },
    },
  });
};
await setPolicy({});

const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const planPath = (planId: string) => r.orgPath(`/plans/${planId}`);
const approvePath = (planId: string) => `${planPath(planId)}/approvals`;
const planRow = (id: string) => db.plan.findUniqueOrThrow({ where: { id } });
const approvalRows = (planId: string) => db.approval.findMany({ where: { planId }, orderBy: { id: 'asc' } });
const envRow = (id: string) => db.environment.findUniqueOrThrow({ where: { id } });
const body = (extra: Record<string, unknown> = {}) => ({
  executionPlanDigest: DIGEST,
  acknowledgedCostUsdPerHour: '5',
  applyImmediately: false,
  ...extra,
});

type Seed = { planId: string; envId: string; executionPlanId: string };

/**
 * A plan in `awaiting_approval` with an accepted execution plan. The plan is compiled through the API
 * (`prepare: false`); the execution plan row is written directly, as the prepare handler would.
 */
async function awaitingPlan(
  o: {
    creator?: typeof t.developer;
    targetKind?: 'simulated' | 'aws';
    cost?: { hourly: string | null; status: string };
    expiresAt?: Date;
  } = {},
): Promise<Seed> {
  const { envId } = await lc.simEnvironment();
  const res = await (o.creator ?? t.developer).agent.call('post', r.orgPath(`/environments/${envId}/plans`), {
    commitSha: COMMIT,
    prepare: false,
  });
  expect(res.status).toBe(201);
  const planId = PlanDtoSchema.parse(res.body).id;
  const executionPlanId = newId();
  await db.executionPlan.create({
    data: {
      id: executionPlanId,
      organizationId: t.org.id,
      planId,
      operationId: newId(),
      status: 'accepted',
      targetKind: o.targetKind ?? 'simulated',
      executionPlanDigest: DIGEST,
      changeSummary: {},
      conformance: {},
      policyResult: [],
      imageDigests: {},
      expiresAt: o.expiresAt ?? new Date(Date.now() + 24 * 3_600_000),
    },
  });
  const cost = o.cost ?? { hourly: '0.04', status: 'estimated' };
  await db.plan.update({
    where: { id: planId },
    data: {
      status: 'awaiting_approval',
      executionPlanId,
      costHourlyUsd: cost.hourly,
      costStatus: cost.status,
    },
  });
  return { planId, envId, executionPlanId };
}

const approve = (planId: string, extra: Record<string, unknown> = {}, agent = t.developer.agent) =>
  agent.call('post', approvePath(planId), body(extra));

describe('POST /plans/{planId}/approvals', () => {
  it('approves the plan, stores the full binding with its digest and answers 201 with the approval', async () => {
    const s = await awaitingPlan();
    const res = await approve(s.planId, { comment: 'looks fine' });
    expect(res.status).toBe(201);
    const out = ApprovePlanResponseSchema.parse(res.body);
    expect(out.operation).toBeNull();
    expect(out.approval).toMatchObject({
      planId: s.planId,
      executionPlanId: s.executionPlanId,
      status: 'active',
      costCeilingUsdPerHour: '5',
      approver: { kind: 'user', id: t.developer.id },
      consumedAt: null,
      invalidatedReason: null,
    });
    expect(await planRow(s.planId)).toMatchObject({ status: 'approved' });

    const [row, ...rest] = await approvalRows(s.planId);
    expect(rest).toHaveLength(0);
    const binding = row?.binding as ApprovalBinding;
    expect(binding).toMatchObject({
      organizationId: t.org.id,
      environmentId: s.envId,
      planId: s.planId,
      executionPlanId: s.executionPlanId,
      executionPlanDigest: DIGEST,
      executionArtifactSha256: null,
      targetId: lc.sim.id,
      targetKind: 'simulated',
      allowedOperation: 'apply',
      costCeilingUsdPerHour: '5',
      estimatedCostUsdPerHour: '0.04',
      costStatus: 'estimated',
      approver: { kind: 'user', id: t.developer.id },
    });
    expect(binding.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.bindingDigest).toBe(bindingDigest(binding));
    expect(out.approval.bindingDigest).toBe(row?.bindingDigest);
    const ttlMs = Date.parse(binding.expiresAt) - Date.parse(binding.approvedAt);
    expect(ttlMs).toBe(60 * 60_000);
  });

  it('records plan.approved in the audit log with the sanitized comment and emits approval.created', async () => {
    const s = await awaitingPlan();
    const before = (await t.audit('plan.approved')).length;
    expect((await approve(s.planId, { comment: 'ship it, token=abcdef0123456789abcdef now' })).status).toBe(
      201,
    );
    const rows = await t.audit('plan.approved');
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)?.metadata).toMatchObject({ environmentId: s.envId, costCeilingUsdPerHour: '5' });
    expect(String(rows.at(-1)?.metadata['comment'])).toContain('ship it');
    expect(String(rows.at(-1)?.metadata['comment'])).not.toContain('abcdef0123456789abcdef');
    const events = await db.domainEvent.findMany({
      where: { environmentId: s.envId, type: 'approval.created' },
    });
    expect(events).toHaveLength(1);
  });

  it('getPlan returns the active approval', async () => {
    const s = await awaitingPlan();
    const created = ApprovePlanResponseSchema.parse((await approve(s.planId)).body);
    const plan = PlanDtoSchema.parse((await t.developer.agent.call('get', planPath(s.planId))).body);
    expect(plan.status).toBe('approved');
    expect(plan.activeApproval).toEqual(created.approval);
  });

  it('honors expiresInMinutes and rejects values outside 5 to 1440 and unknown fields', async () => {
    const s = await awaitingPlan();
    expect((await approve(s.planId, { expiresInMinutes: 4 })).status).toBe(400);
    expect((await approve(s.planId, { expiresInMinutes: 1441 })).status).toBe(400);
    expect((await approve(s.planId, { surprise: true })).status).toBe(400);
    expect((await approve(s.planId, { comment: 'x'.repeat(501) })).status).toBe(400);
    expect((await approve(s.planId, { comment: 'a\u0000b' })).status).toBe(400);
    expect((await approve(s.planId, { acknowledgedCostUsdPerHour: '1234567' })).status).toBe(400);
    expect(await approvalRows(s.planId)).toHaveLength(0);
    const ok = await approve(s.planId, { expiresInMinutes: 5 });
    const binding = (await approvalRows(s.planId))[0]?.binding as ApprovalBinding;
    expect(ok.status).toBe(201);
    expect(Date.parse(binding.expiresAt) - Date.parse(binding.approvedAt)).toBe(5 * 60_000);
  });

  it('repeats the same Idempotency-Key as one approval', async () => {
    const s = await awaitingPlan();
    const key = newId();
    const first = await approve(s.planId).set('Idempotency-Key', key);
    const second = await approve(s.planId).set('Idempotency-Key', key);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(await approvalRows(s.planId)).toHaveLength(1);
  });
});

describe('approval checks', () => {
  it('T-LIFE-05 refuses a wrong execution plan digest with 409 EXECUTION_PLAN_MISMATCH', async () => {
    const s = await awaitingPlan();
    const res = await approve(s.planId, { executionPlanDigest: 'b'.repeat(64) });
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('EXECUTION_PLAN_MISMATCH');
    expect(await approvalRows(s.planId)).toHaveLength(0);
    expect((await planRow(s.planId)).status).toBe('awaiting_approval');
  });

  it('T-LIFE-05 refuses an expired execution plan with 409 PLAN_NOT_READY', async () => {
    const s = await awaitingPlan({ expiresAt: new Date(Date.now() - 3_600_000) });
    const res = await approve(s.planId);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('PLAN_NOT_READY');
    expect(await approvalRows(s.planId)).toHaveLength(0);
  });

  it('T-LIFE-05 refuses an acknowledged ceiling below the estimate with 422 POLICY_DENIED approval.ceiling_below_estimate', async () => {
    const s = await awaitingPlan();
    const res = await approve(s.planId, { acknowledgedCostUsdPerHour: '0.039999' });
    expect(res.status).toBe(422);
    expect(errorOf(res).code).toBe('POLICY_DENIED');
    expect(errorOf(res).details?.[0]?.code).toBe('approval.ceiling_below_estimate');
    expect(await approvalRows(s.planId)).toHaveLength(0);
    expect((await approve(s.planId, { acknowledgedCostUsdPerHour: '0.04' })).status).toBe(201);
  });

  it('refuses a plan that is not awaiting approval', async () => {
    const s = await awaitingPlan();
    await db.plan.update({ where: { id: s.planId }, data: { status: 'compiled' } });
    const res = await approve(s.planId);
    expect(errorOf(res).code).toBe('PLAN_NOT_READY');
  });

  it('refuses a plan prepared under an older policy version with 409 PLAN_NOT_READY and writes nothing', async () => {
    const s = await awaitingPlan();
    await db.orgPolicy.update({
      where: { organizationId: t.org.id },
      data: { version: { increment: 1 } },
    });
    const res = await approve(s.planId);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('PLAN_NOT_READY');
    expect(await approvalRows(s.planId)).toHaveLength(0);
    expect((await planRow(s.planId)).status).toBe('awaiting_approval');
  });

  it('an unknown or partial cost needs failOnUnknownCost=false and acknowledgeUnknownCost=true', async () => {
    const unknown = { hourly: null, status: 'unknown' };
    await setPolicy({ failOnUnknownCost: true });
    const blocked = await awaitingPlan({ cost: unknown });
    const notAllowed = await approve(blocked.planId, { acknowledgeUnknownCost: true });
    expect(notAllowed.status).toBe(422);
    expect(errorOf(notAllowed).code).toBe('POLICY_DENIED');
    expect(errorOf(notAllowed).details?.[0]?.code).toBe('approval.unknown_cost_not_allowed');

    // Changing the policy bumps nothing here: the row is written directly, so the version is unchanged.
    await setPolicy({ failOnUnknownCost: false });
    const open = await awaitingPlan({ cost: { hourly: '0.02', status: 'partial' } });
    const missing = await approve(open.planId);
    expect(missing.status).toBe(422);
    expect(errorOf(missing).details?.[0]?.code).toBe('approval.unknown_cost_unacknowledged');
    expect(await approvalRows(open.planId)).toHaveLength(0);
    const ok = await approve(open.planId, { acknowledgeUnknownCost: true });
    expect(ok.status).toBe(201);
    await setPolicy({ failOnUnknownCost: true });
  });

  it('applyImmediately with a free mutex queues one apply operation and one outbox row in the same transaction', async () => {
    const s = await awaitingPlan();
    const res = await approve(s.planId, { applyImmediately: true });
    expect(res.status).toBe(201);
    const out = ApprovePlanResponseSchema.parse(res.body);
    expect(out.operation).toMatchObject({ type: 'apply', status: 'queued', planId: s.planId });
    const ops = await db.operation.findMany({ where: { environmentId: s.envId } });
    expect(ops.map((o) => o.type)).toEqual(['apply']);
    expect((await envRow(s.envId)).activeOperationId).toBe(ops[0]?.id);
    const outbox = await db.outboxMessage.findMany({ where: { organizationId: t.org.id } });
    expect(
      outbox.filter((m) => (m.payload as { operationId: string }).operationId === ops[0]?.id),
    ).toHaveLength(1);
    // The apply handler arrives with CF-052: the plan stays approved.
    expect((await planRow(s.planId)).status).toBe('approved');
  });

  it('applyImmediately with a held mutex returns operation null and writes no operation', async () => {
    const s = await awaitingPlan();
    const holder = newId();
    const project = await db.environment.findUniqueOrThrow({ where: { id: s.envId } });
    await db.operation.create({
      data: {
        id: holder,
        organizationId: t.org.id,
        type: 'reconcile',
        status: 'queued',
        environmentId: s.envId,
        projectId: project.projectId,
        requestedBy: 'system:test',
        maxAttempts: 3,
        correlationId: newId(),
      },
    });
    await db.environment.update({ where: { id: s.envId }, data: { activeOperationId: holder } });
    const res = await approve(s.planId, { applyImmediately: true });
    expect(res.status).toBe(201);
    expect(ApprovePlanResponseSchema.parse(res.body).operation).toBeNull();
    expect(await db.operation.count({ where: { environmentId: s.envId } })).toBe(1);
    expect(await approvalRows(s.planId)).toHaveLength(1);
    expect((await planRow(s.planId)).status).toBe('approved');
    expect((await envRow(s.envId)).activeOperationId).toBe(holder);
  });
});

describe('who may approve', () => {
  it('lets a developer approve a local plan, and refuses a viewer', async () => {
    const s = await awaitingPlan();
    const denied = await approve(s.planId, {}, t.viewer.agent);
    expect(denied.status).toBe(403);
    expect(await approvalRows(s.planId)).toHaveLength(0);
    expect((await approve(s.planId, {}, t.developer.agent)).status).toBe(201);
  });

  it('refuses a developer when developersCanApproveLocalTargets is false, but not an admin', async () => {
    await setPolicy({ developersCanApproveLocalTargets: false });
    try {
      const s = await awaitingPlan();
      const denied = await approve(s.planId, {}, t.developer.agent);
      expect(denied.status).toBe(403);
      expect(errorOf(denied).code).toBe('FORBIDDEN');
      expect(await approvalRows(s.planId)).toHaveLength(0);
      expect((await approve(s.planId, {}, t.admin.agent)).status).toBe(201);
    } finally {
      await setPolicy({ developersCanApproveLocalTargets: true });
    }
  });

  it('refuses the plan creator with 403 SELF_APPROVAL_FORBIDDEN when requireSeparateApprover is on', async () => {
    await setPolicy({ requireSeparateApprover: true });
    try {
      const s = await awaitingPlan({ creator: t.developer });
      const own = await approve(s.planId, {}, t.developer.agent);
      expect(own.status).toBe(403);
      expect(errorOf(own).code).toBe('SELF_APPROVAL_FORBIDDEN');
      expect(await approvalRows(s.planId)).toHaveLength(0);
      expect((await approve(s.planId, {}, t.admin.agent)).status).toBe(201);
    } finally {
      await setPolicy({ requireSeparateApprover: false });
    }
  });

  it('an API key with plans:approve-local approves a sim plan, and gets 403 on an aws plan', async () => {
    const secret = await t.apiKeySecret();
    const viaKey = (planId: string) =>
      request(r.h.app).post(approvePath(planId)).set('Authorization', `Bearer ${secret}`).send(body());
    const sim = await awaitingPlan();
    const ok = await viaKey(sim.planId);
    expect(ok.status).toBe(201);
    expect(ApprovePlanResponseSchema.parse(ok.body).approval.approver.kind).toBe('api_key');

    const aws = await awaitingPlan({ targetKind: 'aws' });
    const denied = await viaKey(aws.planId);
    expect(denied.status).toBe(403);
    expect(errorOf(denied).code).toBe('SCOPE_INSUFFICIENT');
    expect(await approvalRows(aws.planId)).toHaveLength(0);
    expect((await planRow(aws.planId)).status).toBe('awaiting_approval');
  });

  it('an aws plan needs plans.approve_aws: a developer gets 403 and an owner approves', async () => {
    const s = await awaitingPlan({ targetKind: 'aws' });
    expect((await approve(s.planId, {}, t.developer.agent)).status).toBe(403);
    expect((await approve(s.planId, {}, t.owner.agent)).status).toBe(201);
  });

  it('answers 404 for a plan of another organization', async () => {
    const s = await awaitingPlan();
    const res = await t.stranger.agent.call(
      'post',
      `/v1/orgs/${t.otherOrg.id}/plans/${s.planId}/approvals`,
      body(),
    );
    expect(res.status).toBe(404);
    expect(await approvalRows(s.planId)).toHaveLength(0);
  });
});

describe('approval races and supersession', () => {
  it('T-LIFE-06 two concurrent approvals give exactly one active approval and PLAN_NOT_READY for the loser', async () => {
    const s = await awaitingPlan();
    const [a, b] = await Promise.all([
      approve(s.planId, {}, t.owner.agent),
      approve(s.planId, {}, t.admin.agent),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect(errorOf(loser).code).toBe('PLAN_NOT_READY');
    const rows = await approvalRows(s.planId);
    expect(rows.filter((row) => row.status === 'active')).toHaveLength(1);
    expect(rows).toHaveLength(1);
  });

  it('T-LIFE-03 a new plan supersedes the approved plan and invalidates its approval', async () => {
    const s = await awaitingPlan();
    expect((await approve(s.planId)).status).toBe(201);
    const next = await t.developer.agent.call('post', r.orgPath(`/environments/${s.envId}/plans`), {
      commitSha: COMMIT,
      prepare: false,
    });
    expect(next.status).toBe(201);
    expect((await planRow(s.planId)).status).toBe('superseded');
    const [row] = await approvalRows(s.planId);
    expect(row).toMatchObject({ status: 'invalidated', invalidatedReason: 'plan_superseded' });
  });
});

describe('DELETE /approvals/{approvalId}', () => {
  const revoke = (id: string, agent = t.developer.agent) =>
    agent.call('delete', r.orgPath(`/approvals/${id}`));
  async function approved(o: Parameters<typeof awaitingPlan>[0] = {}) {
    const s = await awaitingPlan(o);
    const out = ApprovePlanResponseSchema.parse((await approve(s.planId)).body);
    return { ...s, approvalId: out.approval.id };
  }

  it('revokes an active approval and puts a plan with a fresh execution plan back to awaiting_approval', async () => {
    const s = await approved();
    const res = await revoke(s.approvalId);
    expect(res.status).toBe(200);
    expect(ApprovalDtoSchema.parse(res.body).status).toBe('revoked');
    expect((await planRow(s.planId)).status).toBe('awaiting_approval');
    expect((await t.audit('approval.revoked')).at(-1)?.metadata).toMatchObject({ planId: s.planId });
    const plan = PlanDtoSchema.parse((await t.developer.agent.call('get', planPath(s.planId))).body);
    expect(plan.activeApproval).toBeNull();
    // The plan can be approved again.
    expect((await approve(s.planId)).status).toBe(201);
  });

  it('expires the plan when its execution plan is no longer fresh', async () => {
    const s = await approved();
    await db.executionPlan.update({
      where: { id: s.executionPlanId },
      data: { expiresAt: new Date(Date.now() - 3_600_000) },
    });
    expect((await revoke(s.approvalId)).status).toBe(200);
    expect((await planRow(s.planId)).status).toBe('expired');
  });

  it('refuses an approval that is not active with 409 and changes nothing', async () => {
    const s = await approved();
    expect((await revoke(s.approvalId)).status).toBe(200);
    const again = await revoke(s.approvalId);
    expect(again.status).toBe(409);
    expect(errorOf(again).code).toBe('APPROVAL_INVALIDATED');
    expect((await planRow(s.planId)).status).toBe('awaiting_approval');
  });

  it('allows the approver and an admin, and refuses another developer, a viewer and an API key', async () => {
    const s = await approved();
    expect((await revoke(s.approvalId, t.viewer.agent)).status).toBe(403);
    expect((await revoke(s.approvalId, t.owner.agent)).status).toBe(200);

    const mine = await approved();
    const secret = await t.apiKeySecret();
    const viaKey = await request(r.h.app)
      .delete(r.orgPath(`/approvals/${mine.approvalId}`))
      .set('Authorization', `Bearer ${secret}`);
    expect(viaKey.status).toBe(403);
    expect((await approvalRows(mine.planId))[0]?.status).toBe('active');
    // Same user as the approver.
    expect((await revoke(mine.approvalId, t.developer.agent)).status).toBe(200);

    const theirs = await approved();
    await db.approval.update({
      where: { id: theirs.approvalId },
      data: { approverUserId: t.admin.id },
    });
    const denied = await revoke(theirs.approvalId, t.developer.agent);
    expect(denied.status).toBe(403);
    expect((await revoke(theirs.approvalId, t.admin.agent)).status).toBe(200);
  });

  it('answers 404 for an unknown approval and for one of another organization', async () => {
    const s = await approved();
    expect((await revoke(newId())).status).toBe(404);
    const other = await t.stranger.agent.call(
      'delete',
      `/v1/orgs/${t.otherOrg.id}/approvals/${s.approvalId}`,
    );
    expect(other.status).toBe(404);
    expect((await approvalRows(s.planId))[0]?.status).toBe('active');
  });
});

describe('PUT /policy after an approval', () => {
  it('T-LIFE-08 invalidates active approvals with policy_changed and expires awaiting and approved plans', async () => {
    const approvedPlan = await awaitingPlan();
    expect((await approve(approvedPlan.planId)).status).toBe(201);
    const waiting = await awaitingPlan();
    const compiled = await awaitingPlan();
    await db.plan.update({ where: { id: compiled.planId }, data: { status: 'compiled' } });

    const row = await policyRow();
    const res = await t.owner.agent
      .call('put', r.orgPath('/policy'), {
        settings: { ...(row.settings as Record<string, unknown>), maxTtlHours: 33 },
      })
      .set('If-Match', `"${String(row.version)}"`);
    expect(res.status).toBe(200);

    const [approval] = await approvalRows(approvedPlan.planId);
    expect(approval).toMatchObject({ status: 'invalidated', invalidatedReason: 'policy_changed' });
    expect(await planRow(approvedPlan.planId)).toMatchObject({
      status: 'expired',
      statusReason: 'policy_changed',
    });
    expect(await planRow(waiting.planId)).toMatchObject({
      status: 'expired',
      statusReason: 'policy_changed',
    });
    expect((await planRow(compiled.planId)).status).toBe('compiled');
    expect((await envRow(approvedPlan.envId)).openPlanId).toBeNull();
  });

  it('a failed policy update (stale ETag) leaves approvals and plans alone', async () => {
    const s = await awaitingPlan();
    expect((await approve(s.planId)).status).toBe(201);
    const row = await policyRow();
    const res = await t.owner.agent
      .call('put', r.orgPath('/policy'), { settings: row.settings })
      .set('If-Match', `"${String(row.version - 1)}"`);
    expect(res.status).toBe(409);
    expect((await approvalRows(s.planId))[0]?.status).toBe('active');
    expect((await planRow(s.planId)).status).toBe('approved');
  });
});

describe('rate-limit classes', () => {
  it('puts both approval routes in the session or key class, never in the auth class', () => {
    const mine = registeredRoutes().filter((route) => /\/(approvals)(\/|$)/.test(route.path));
    expect(mine.map((route) => `${route.method} ${route.path}`).sort()).toEqual([
      'delete /v1/orgs/:orgId/approvals/:approvalId',
      'post /v1/orgs/:orgId/plans/:planId/approvals',
    ]);
    for (const route of mine) {
      expect(classifyRequest(route.method, route.path, 'user')).toBe('session');
      expect(classifyRequest(route.method, route.path, 'api_key')).toBe('key');
    }
  });
});
