import {
  DEFAULT_ORG_POLICY,
  ErrorEnvelopeSchema,
  PlanDtoSchema,
  PreparePlanResponseSchema,
} from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { factories } from '@cloudforge/test-utils';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { classifyRequest } from '../src/middleware/rate-limit.js';
import { registeredRoutes } from '../src/http/route.js';
import { setupLifecycle, specYaml } from './helpers/lifecycle.js';

const lc = await setupLifecycle('pl');
const { r, t, project, db } = lc;

afterAll(async () => {
  await r.close();
});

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

const COMMIT = 'e'.repeat(40);
const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const plansPath = (envId: string) => r.orgPath(`/environments/${envId}/plans`);
const createPlan = (envId: string, body: Record<string, unknown> = {}, agent = t.developer.agent) =>
  agent.call('post', plansPath(envId), { commitSha: COMMIT, ...body });
const planOf = (res: Response) => PlanDtoSchema.parse(res.body);
const opsOf = (envId: string) =>
  db.operation.findMany({ where: { environmentId: envId }, orderBy: { id: 'asc' } });
const envRow = (id: string) => db.environment.findUniqueOrThrow({ where: { id } });
const planRow = (id: string) => db.plan.findUniqueOrThrow({ where: { id } });
const planCount = (envId: string) => db.plan.count({ where: { environmentId: envId } });
async function outboxFor(operationIds: string[]): Promise<number> {
  const rows = await db.outboxMessage.findMany({ where: { organizationId: t.org.id } });
  return rows.filter((row) => operationIds.includes((row.payload as { operationId: string }).operationId))
    .length;
}
async function eventTypes(envId: string): Promise<string[]> {
  return (await db.domainEvent.findMany({ where: { environmentId: envId }, orderBy: { seq: 'asc' } })).map(
    (e) => e.type,
  );
}

describe('POST /environments/{envId}/plans', () => {
  it('stores a compiled plan, moves it to preparing and queues one prepare operation with one outbox row', async () => {
    const { envId } = await lc.simEnvironment();
    const res = await createPlan(envId, { commitSha: undefined });
    expect(res.status).toBe(201);
    const plan = planOf(res);
    expect(plan).toMatchObject({
      status: 'preparing',
      action: 'create',
      planningProfile: 'minimal-cost',
      document: { documentVersion: 1, status: 'feasible' },
      executionPlan: null,
      activeApproval: null,
      createdBy: { kind: 'user', id: t.developer.id },
      environmentId: envId,
    });
    expect(plan.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(plan.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.versions.compiler).toBe((await planRow(plan.id)).compilerVersion);
    const [op, ...rest] = await opsOf(envId);
    expect(rest).toEqual([]);
    expect(op).toMatchObject({ type: 'prepare', status: 'queued', planId: plan.id, maxAttempts: 3 });
    expect(await outboxFor([op?.id ?? ''])).toBe(1);
    const env = await envRow(envId);
    expect(env).toMatchObject({ openPlanId: plan.id, activeOperationId: op?.id });
    expect(await eventTypes(envId)).toEqual([
      'environment.created',
      'plan.created',
      'operation.queued',
      'plan.status_changed',
    ]);
    expect((await t.audit('plan.created')).length).toBeGreaterThan(0);
  });

  it('with prepare false the plan stays compiled and no operation is created', async () => {
    const { envId } = await lc.simEnvironment();
    const plan = planOf(await createPlan(envId, { prepare: false }));
    expect(plan.status).toBe('compiled');
    expect(await opsOf(envId)).toEqual([]);
    expect((await envRow(envId)).openPlanId).toBe(plan.id);
    expect(await eventTypes(envId)).toEqual(['environment.created', 'plan.created']);
  });

  it('gives the same plan digest for the same inputs', async () => {
    const { envId } = await lc.simEnvironment();
    const first = planOf(await createPlan(envId, { prepare: false }));
    const second = planOf(await createPlan(envId, { prepare: false }));
    expect(first.id).not.toBe(second.id);
    expect(first.planDigest).toBe(second.planDigest);
  });

  it('T-LIFE-03 a new plan supersedes the open plan and invalidates its approvals', async () => {
    const { envId } = await lc.simEnvironment();
    const first = planOf(await createPlan(envId, { prepare: false }));
    const approval = await factories.approval(db, { organizationId: t.org.id, planId: first.id });
    const second = planOf(await createPlan(envId, { prepare: false }));
    expect(await planRow(first.id)).toMatchObject({ status: 'superseded', supersededByPlanId: second.id });
    expect(await db.approval.findUniqueOrThrow({ where: { id: approval.id } })).toMatchObject({
      status: 'invalidated',
      invalidatedReason: 'plan_superseded',
    });
    expect((await envRow(envId)).openPlanId).toBe(second.id);
    const types = await eventTypes(envId);
    expect(types).toEqual(expect.arrayContaining(['plan.status_changed', 'approval.status_changed']));
    const stale = await t.developer.agent.call('post', r.orgPath(`/plans/${first.id}/prepare`));
    expect(errorOf(stale).code).toBe('PLAN_NOT_READY');
  });

  it('T-LIFE-03 a queued prepare of the old plan is cancelled and the new plan takes the mutex', async () => {
    const { envId } = await lc.simEnvironment();
    const first = planOf(await createPlan(envId));
    const [oldOp] = await opsOf(envId);
    const second = planOf(await createPlan(envId));
    expect(await planRow(first.id)).toMatchObject({ status: 'superseded' });
    expect(await db.operation.findUniqueOrThrow({ where: { id: oldOp?.id ?? '' } })).toMatchObject({
      status: 'cancelled',
    });
    expect(second.status).toBe('preparing');
    const ops = await opsOf(envId);
    expect(ops.filter((o) => o.status === 'queued')).toHaveLength(1);
    expect((await envRow(envId)).activeOperationId).toBe(ops.find((o) => o.status === 'queued')?.id);
  });

  it('T-LIFE-03 a running prepare is asked to stop and the new plan stays compiled (201)', async () => {
    const { envId } = await lc.simEnvironment();
    const first = planOf(await createPlan(envId));
    const [oldOp] = await opsOf(envId);
    await db.operation.update({
      where: { id: oldOp?.id ?? '' },
      data: { status: 'running', phase: 'build' },
    });
    const res = await createPlan(envId);
    expect(res.status).toBe(201);
    expect(planOf(res).status).toBe('compiled');
    expect(await planRow(first.id)).toMatchObject({ status: 'superseded' });
    expect(await db.operation.findUniqueOrThrow({ where: { id: oldOp?.id ?? '' } })).toMatchObject({
      status: 'cancel_requested',
    });
    expect(await opsOf(envId)).toHaveLength(1);
    expect((await envRow(envId)).activeOperationId).toBe(oldOp?.id);
  });

  it('T-LIFE-02 a second preparePlan while a prepare is active gives 409 ENVIRONMENT_BUSY and adds no operation or outbox row', async () => {
    const { envId } = await lc.simEnvironment();
    planOf(await createPlan(envId));
    const [oldOp] = await opsOf(envId);
    await db.operation.update({ where: { id: oldOp?.id ?? '' }, data: { status: 'running' } });
    const second = planOf(await createPlan(envId));
    expect(second.status).toBe('compiled');
    const outboxBefore = await outboxFor([oldOp?.id ?? '']);
    const res = await t.developer.agent.call('post', r.orgPath(`/plans/${second.id}/prepare`));
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('ENVIRONMENT_BUSY');
    expect(await opsOf(envId)).toHaveLength(1);
    expect(await outboxFor([oldOp?.id ?? ''])).toBe(outboxBefore);
    expect((await planRow(second.id)).status).toBe('compiled');
  });

  it('preparePlan queues the operation (202 with an OperationDto) and refuses a plan that is no longer compiled', async () => {
    const { envId } = await lc.simEnvironment();
    const plan = planOf(await createPlan(envId, { prepare: false }));
    const res = await t.developer.agent.call('post', r.orgPath(`/plans/${plan.id}/prepare`));
    expect(res.status).toBe(202);
    const body = PreparePlanResponseSchema.parse(res.body);
    expect(body.plan.status).toBe('preparing');
    expect(body.operation).toMatchObject({
      type: 'prepare',
      status: 'queued',
      planId: plan.id,
      environmentId: envId,
      maxAttempts: 3,
      failure: null,
      requestedBy: { kind: 'user', id: t.developer.id },
    });
    const again = await t.developer.agent.call('post', r.orgPath(`/plans/${plan.id}/prepare`));
    expect(errorOf(again).code).toBe('PLAN_NOT_READY');
    expect(await opsOf(envId)).toHaveLength(1);
    expect((await t.viewer.agent.call('post', r.orgPath(`/plans/${plan.id}/prepare`))).status).toBe(403);
  });

  it('answers 409 ENVIRONMENT_BUSY and stores nothing while an apply runs or the open plan is applying', async () => {
    const { envId } = await lc.simEnvironment();
    const opId = newId();
    await db.operation.create({
      data: {
        id: opId,
        organizationId: t.org.id,
        type: 'apply',
        status: 'running',
        environmentId: envId,
        projectId: project.id,
        requestedBy: 'system:test',
        maxAttempts: 3,
        attemptCount: 1,
        correlationId: newId(),
      },
    });
    await db.environment.update({ where: { id: envId }, data: { activeOperationId: opId } });
    const res = await createPlan(envId);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('ENVIRONMENT_BUSY');
    expect(await planCount(envId)).toBe(0);
    expect(await opsOf(envId)).toHaveLength(1);

    const other = await lc.simEnvironment();
    const applying = planOf(await createPlan(other.envId, { prepare: false }));
    await db.plan.update({ where: { id: applying.id }, data: { status: 'applying' } });
    const blocked = await createPlan(other.envId);
    expect(errorOf(blocked).code).toBe('ENVIRONMENT_BUSY');
    expect(await planCount(other.envId)).toBe(1);
    expect((await planRow(applying.id)).status).toBe('applying');
  });

  it.each([
    ['deleting', { status: 'deleting' as const }],
    ['deleted', { status: 'deleted' as const }],
    ['needs_intervention', { status: 'needs_intervention' as const }],
    ['a delete intent', { deleteRequestedAt: new Date(), deleteReason: 'manual' as const }],
  ])('answers 409 ENVIRONMENT_STATE_INVALID for %s and stores nothing', async (_name, data) => {
    const { envId } = await lc.simEnvironment();
    await db.environment.update({ where: { id: envId }, data });
    const res = await createPlan(envId);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('ENVIRONMENT_STATE_INVALID');
    expect(await planCount(envId)).toBe(0);
    expect(await opsOf(envId)).toEqual([]);
  });

  it('stores a rejected plan and answers 422 PLAN_INFEASIBLE with the plan id in the first detail', async () => {
    await db.deploymentTarget.update({ where: { id: lc.aws.id }, data: { liveEnabled: true } });
    try {
      const { specId } = await lc.createSpec('notes-aws.yaml');
      const env = await lc.createEnvironment(specId);
      const rev = await t.developer.agent.call('post', r.orgPath(`/specs/${specId}/revisions`), {
        baseRevision: 1,
        contentYaml: specYaml('notes-aws-too-cheap.yaml'),
      });
      const revisionId = (rev.body as { id: string }).id;
      const res = await createPlan(env.id, { specRevisionId: revisionId });
      expect(res.status).toBe(422);
      const error = errorOf(res);
      expect(error.code).toBe('PLAN_INFEASIBLE');
      expect(error.details?.[0]).toMatchObject({
        code: 'plan.rejected',
        message: 'The plan was rejected and stored for review.',
      });
      const planId = (error.details?.[0]?.meta as { planId: string }).planId;
      const stored = await planRow(planId);
      expect(stored).toMatchObject({
        status: 'rejected',
        statusReason: 'PLAN_INFEASIBLE',
        planDigest: null,
        environmentId: env.id,
      });
      expect(error.details?.map((d) => d.code)).toContain('P-COST-HOURLY-MAX');
      const read = await t.viewer.agent.call('get', r.orgPath(`/plans/${planId}`));
      expect(planOf(read)).toMatchObject({ status: 'rejected', document: { status: 'infeasible' } });
      expect(await opsOf(env.id)).toEqual([]);
      expect((await envRow(env.id)).openPlanId).toBeNull();
      expect(await eventTypes(env.id)).toEqual(['environment.created', 'plan.created']);
    } finally {
      await db.deploymentTarget.update({ where: { id: lc.aws.id }, data: { liveEnabled: false } });
    }
  });

  it('answers 422 COMPILE_FAILED (compile.target_mismatch) when the revision targets another target, and stores the plan', async () => {
    const { specId, envId } = await lc.simEnvironment();
    const rev = await t.developer.agent.call('post', r.orgPath(`/specs/${specId}/revisions`), {
      baseRevision: 1,
      contentYaml: specYaml('notes-aws.yaml'),
    });
    const res = await createPlan(envId, { specRevisionId: (rev.body as { id: string }).id });
    expect(res.status).toBe(422);
    const error = errorOf(res);
    expect(error.code).toBe('COMPILE_FAILED');
    expect(error.details?.map((d) => d.code)).toContain('compile.target_mismatch');
    const planId = (error.details?.[0]?.meta as { planId: string }).planId;
    expect(await planRow(planId)).toMatchObject({ status: 'rejected', statusReason: 'COMPILE_FAILED' });
    expect((await envRow(envId)).openPlanId).toBeNull();
  });

  it('answers 404 for a spec revision of another spec', async () => {
    const a = await lc.simEnvironment();
    const b = await lc.createSpec('notes-sim.yaml');
    const res = await createPlan(a.envId, { specRevisionId: b.revisionId });
    expect(res.status).toBe(404);
    expect(await planCount(a.envId)).toBe(0);
  });

  it('repeats the same Idempotency-Key as one plan', async () => {
    const { envId } = await lc.simEnvironment();
    const key = `plan-${newId()}`;
    const first = await createPlan(envId, { prepare: false }).set('Idempotency-Key', key);
    const second = await createPlan(envId, { prepare: false }).set('Idempotency-Key', key);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(planOf(second).id).toBe(planOf(first).id);
    expect(await planCount(envId)).toBe(1);
  });

  it('refuses viewers (403) and read-only API keys, and accepts a key with environments:write', async () => {
    const { envId } = await lc.simEnvironment();
    expect((await createPlan(envId, {}, t.viewer.agent)).status).toBe(403);
    const readKey = await t.owner.agent.call('post', r.orgPath('/api-keys'), {
      name: 'ro-plans',
      scopes: ['read'],
    });
    const readSecret = (readKey.body as { secret: string }).secret;
    const denied = await request(r.h.app)
      .post(plansPath(envId))
      .set('Authorization', `Bearer ${readSecret}`)
      .send({ commitSha: COMMIT });
    expect(denied.status).toBe(403);
    const ok = await request(r.h.app)
      .post(plansPath(envId))
      .set('Authorization', `Bearer ${await t.apiKeySecret()}`)
      .send({ commitSha: COMMIT, prepare: false });
    expect(ok.status).toBe(201);
    expect(planOf(ok).createdBy.kind).toBe('api_key');
  });
});

describe('reading and cancelling plans', () => {
  it('lists plans newest first with a cursor and reads one plan', async () => {
    const { envId } = await lc.simEnvironment();
    const a = planOf(await createPlan(envId, { prepare: false }));
    const b = planOf(await createPlan(envId, { prepare: false }));
    const first = await t.viewer.agent.call('get', `${plansPath(envId)}?limit=1`);
    const page = first.body as { items: { id: string }[]; nextCursor: string | null };
    expect(page.items.map((p) => p.id)).toEqual([b.id]);
    const second = await t.viewer.agent.call(
      'get',
      `${plansPath(envId)}?limit=1&cursor=${page.nextCursor ?? ''}`,
    );
    expect((second.body as typeof page).items.map((p) => p.id)).toEqual([a.id]);
    const one = await t.viewer.agent.call('get', r.orgPath(`/plans/${a.id}`));
    expect(planOf(one)).toMatchObject({ id: a.id, status: 'superseded' });
  });

  it('cancels a compiled plan (releasing the open plan) and refuses a second cancel with PLAN_NOT_READY', async () => {
    const { envId } = await lc.simEnvironment();
    const plan = planOf(await createPlan(envId, { prepare: false }));
    const res = await t.developer.agent.call('post', r.orgPath(`/plans/${plan.id}/cancel`));
    expect(res.status).toBe(200);
    expect(planOf(res).status).toBe('cancelled');
    expect((await envRow(envId)).openPlanId).toBeNull();
    const again = await t.developer.agent.call('post', r.orgPath(`/plans/${plan.id}/cancel`));
    expect(errorOf(again).code).toBe('PLAN_NOT_READY');
    expect((await t.viewer.agent.call('post', r.orgPath(`/plans/${plan.id}/cancel`))).status).toBe(403);
  });

  it('cancels a plan awaiting approval and invalidates its approval; refuses a preparing plan', async () => {
    const { envId } = await lc.simEnvironment();
    const waiting = planOf(await createPlan(envId, { prepare: false }));
    await db.plan.update({ where: { id: waiting.id }, data: { status: 'awaiting_approval' } });
    const approval = await factories.approval(db, { organizationId: t.org.id, planId: waiting.id });
    expect((await t.developer.agent.call('post', r.orgPath(`/plans/${waiting.id}/cancel`))).status).toBe(200);
    expect((await db.approval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('invalidated');

    const other = await lc.simEnvironment();
    const preparing = planOf(await createPlan(other.envId));
    const refused = await t.developer.agent.call('post', r.orgPath(`/plans/${preparing.id}/cancel`));
    expect(errorOf(refused).code).toBe('PLAN_NOT_READY');
  });

  it('T-SEC-01 a plan or environment of another organization is 404 for read, create, prepare and cancel', async () => {
    const { envId } = await lc.simEnvironment();
    const plan = planOf(await createPlan(envId, { prepare: false }));
    const other = `/v1/orgs/${t.otherOrg.id}`;
    expect((await t.stranger.agent.call('get', `${other}/plans/${plan.id}`)).status).toBe(404);
    expect((await t.stranger.agent.call('post', `${other}/plans/${plan.id}/prepare`)).status).toBe(404);
    expect((await t.stranger.agent.call('post', `${other}/plans/${plan.id}/cancel`)).status).toBe(404);
    expect((await t.stranger.agent.call('get', `${other}/environments/${envId}/plans`)).status).toBe(404);
    const created = await t.stranger.agent.call('post', `${other}/environments/${envId}/plans`, {
      commitSha: COMMIT,
    });
    expect(created.status).toBe(404);
    expect(await planCount(envId)).toBe(1);
    expect((await planRow(plan.id)).status).toBe('compiled');
  });
});

describe('rate-limit classes', () => {
  it('puts every new route in the session or key class, never in the auth class', () => {
    const mine = registeredRoutes().filter((route) =>
      /\/(specs|spec-validations|environments|plans)(\/|$)/.test(route.path),
    );
    expect(mine.length).toBeGreaterThanOrEqual(18);
    for (const route of mine) {
      expect(classifyRequest(route.method, route.path, 'user'), `${route.method} ${route.path}`).toBe(
        'session',
      );
      expect(classifyRequest(route.method, route.path, 'api_key'), `${route.method} ${route.path}`).toBe(
        'key',
      );
    }
  });
});
