import {
  ApprovePlanResponseSchema,
  DEFAULT_ORG_POLICY,
  ErrorEnvelopeSchema,
  OperationDtoSchema,
  PlanDtoSchema,
} from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { registeredRoutes } from '../src/http/route.js';
import { classifyRequest } from '../src/middleware/rate-limit.js';
import { setupLifecycle } from './helpers/lifecycle.js';

const lc = await setupLifecycle('apl');
const { r, t, db } = lc;

afterAll(async () => {
  await r.close();
});

await db.orgPolicy.update({
  where: { organizationId: t.org.id },
  data: {
    settings: {
      ...DEFAULT_ORG_POLICY,
      quotas: { maxActiveEnvironments: { simulated: 500, local_docker: 500, aws: 500 } },
    },
  },
});

const DIGEST = 'a'.repeat(64);
const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const applyPath = (planId: string) => r.orgPath(`/plans/${planId}/apply`);
const planRow = (id: string) => db.plan.findUniqueOrThrow({ where: { id } });
const envRow = (id: string) => db.environment.findUniqueOrThrow({ where: { id } });

type Seed = { planId: string; envId: string; approvalId: string };

/** A plan approved without applyImmediately, so no apply operation exists yet. */
async function approvedPlan(): Promise<Seed> {
  const { envId } = await lc.simEnvironment();
  const created = await t.developer.agent.call('post', r.orgPath(`/environments/${envId}/plans`), {
    commitSha: 'c'.repeat(40),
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
      expiresAt: new Date(Date.now() + 24 * 3_600_000),
    },
  });
  await db.plan.update({
    where: { id: planId },
    data: { status: 'awaiting_approval', executionPlanId, costHourlyUsd: '0.04', costStatus: 'estimated' },
  });
  const res = await t.developer.agent.call('post', r.orgPath(`/plans/${planId}/approvals`), {
    executionPlanDigest: DIGEST,
    acknowledgedCostUsdPerHour: '5',
    applyImmediately: false,
  });
  expect(res.status).toBe(201);
  return { planId, envId, approvalId: ApprovePlanResponseSchema.parse(res.body).approval.id };
}

const apply = (s: Seed, body: unknown = { approvalId: s.approvalId }, agent = t.developer.agent) =>
  agent.call('post', applyPath(s.planId), body);

describe('POST /plans/{planId}/apply', () => {
  it('queues one apply operation with one outbox row and takes the environment mutex', async () => {
    const s = await approvedPlan();
    const res = await apply(s);
    expect(res.status).toBe(202);
    const op = OperationDtoSchema.parse((res.body as { operation: unknown }).operation);
    expect(op).toMatchObject({
      type: 'apply',
      status: 'queued',
      planId: s.planId,
      environmentId: s.envId,
      requestedBy: { kind: 'user', id: t.developer.id },
    });
    expect((await envRow(s.envId)).activeOperationId).toBe(op.id);
    const outbox = await db.outboxMessage.findMany({ where: { organizationId: t.org.id } });
    expect(outbox.filter((m) => (m.payload as { operationId: string }).operationId === op.id)).toHaveLength(
      1,
    );
    expect((await planRow(s.planId)).status).toBe('approved');
    expect((await t.audit('plan.apply_requested')).at(-1)?.metadata).toMatchObject({
      approvalId: s.approvalId,
      operationId: op.id,
    });
  });

  it('refuses a second apply while the first is queued with 409 ENVIRONMENT_BUSY and adds nothing', async () => {
    const s = await approvedPlan();
    expect((await apply(s)).status).toBe(202);
    const again = await apply(s);
    expect(again.status).toBe(409);
    expect(errorOf(again).code).toBe('ENVIRONMENT_BUSY');
    expect(await db.operation.count({ where: { environmentId: s.envId, type: 'apply' } })).toBe(1);
  });

  it('refuses an expired approval with 409 APPROVAL_EXPIRED', async () => {
    const s = await approvedPlan();
    await db.approval.update({
      where: { id: s.approvalId },
      data: { expiresAt: new Date(Date.now() - 3_600_000) },
    });
    const res = await apply(s);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('APPROVAL_EXPIRED');
    expect(await db.operation.count({ where: { environmentId: s.envId, type: 'apply' } })).toBe(0);
  });

  it('refuses a revoked or invalidated approval with 409 APPROVAL_INVALIDATED', async () => {
    const s = await approvedPlan();
    expect((await t.developer.agent.call('delete', r.orgPath(`/approvals/${s.approvalId}`))).status).toBe(
      200,
    );
    const res = await apply(s);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('APPROVAL_INVALIDATED');
    const other = await approvedPlan();
    await db.approval.update({
      where: { id: other.approvalId },
      data: { status: 'invalidated', invalidatedReason: 'policy_changed' },
    });
    expect(errorOf(await apply(other)).code).toBe('APPROVAL_INVALIDATED');
  });

  it('refuses a plan that is not approved with 409 PLAN_NOT_READY', async () => {
    const s = await approvedPlan();
    await db.plan.update({ where: { id: s.planId }, data: { status: 'awaiting_approval' } });
    const res = await apply(s);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('PLAN_NOT_READY');
  });

  it('answers 404 for an approval of another plan, an unknown approval and a plan of another organization', async () => {
    const a = await approvedPlan();
    const b = await approvedPlan();
    expect((await apply(a, { approvalId: b.approvalId })).status).toBe(404);
    expect((await apply(a, { approvalId: newId() })).status).toBe(404);
    const foreign = await t.stranger.agent.call('post', `/v1/orgs/${t.otherOrg.id}/plans/${a.planId}/apply`, {
      approvalId: a.approvalId,
    });
    expect(foreign.status).toBe(404);
    expect(await db.operation.count({ where: { environmentId: a.envId, type: 'apply' } })).toBe(0);
  });

  it('refuses a viewer with 403, bad bodies with 400, and an environment with a delete request with 409', async () => {
    const s = await approvedPlan();
    expect((await apply(s, undefined, t.viewer.agent)).status).toBe(403);
    expect((await apply(s, { approvalId: 'nope' })).status).toBe(400);
    expect((await apply(s, { approvalId: s.approvalId, extra: 1 })).status).toBe(400);
    expect((await apply(s, {})).status).toBe(400);
    await db.environment.update({
      where: { id: s.envId },
      data: { deleteRequestedAt: new Date(), deleteRequestedBy: 'user:x', deleteReason: 'manual' },
    });
    const res = await apply(s);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('ENVIRONMENT_STATE_INVALID');
    expect(await db.operation.count({ where: { environmentId: s.envId, type: 'apply' } })).toBe(0);
  });

  it('accepts an API key with environments:write, and replays one Idempotency-Key as one operation', async () => {
    const s = await approvedPlan();
    const key = await t.apiKeySecret();
    const call = () =>
      request(r.h.app)
        .post(applyPath(s.planId))
        .set('Authorization', `Bearer ${key}`)
        .set('Idempotency-Key', 'apply-once-' + s.planId)
        .send({ approvalId: s.approvalId });
    const first = await call();
    expect(first.status).toBe(202);
    const second = await call();
    expect(second.status).toBe(202);
    expect(second.body).toEqual(first.body);
    expect(await db.operation.count({ where: { environmentId: s.envId, type: 'apply' } })).toBe(1);
  });

  it('is in the session or key rate-limit class, never the auth class', () => {
    const route = registeredRoutes().find((x) => x.path === '/v1/orgs/:orgId/plans/:planId/apply');
    expect(route).toMatchObject({ method: 'post', permission: 'plans.create' });
    expect(classifyRequest('post', route?.path ?? '', 'user')).toBe('session');
    expect(classifyRequest('post', route?.path ?? '', 'api_key')).toBe('key');
  });
});
