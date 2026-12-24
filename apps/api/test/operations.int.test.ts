import { DEFAULT_ORG_POLICY, ErrorEnvelopeSchema, OperationDtoSchema } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { registeredRoutes } from '../src/http/route.js';
import { classifyRequest } from '../src/middleware/rate-limit.js';
import { setupLifecycle } from './helpers/lifecycle.js';

const lc = await setupLifecycle('op');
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
          simulated: 500,
          aws: 500,
        },
      },
    },
  },
});

const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const opPath = (id: string, tail = '') => r.orgPath(`/operations/${id}${tail}`);
const opRow = (id: string) => db.operation.findUniqueOrThrow({ where: { id } });
const envRow = (id: string) => db.environment.findUniqueOrThrow({ where: { id } });

type OpType = 'analyze' | 'prepare' | 'apply' | 'destroy' | 'reconcile';
type OpStatus =
  | 'queued'
  | 'running'
  | 'retry_wait'
  | 'cancel_requested'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'outcome_unknown';

/** Inserts an operation of the lifecycle organization. `mutex` makes it the environment's active one. */
async function seedOp(
  o: {
    type?: OpType;
    status?: OpStatus;
    envId?: string | null;
    planId?: string | null;
    analysisId?: string | null;
    failureClass?: 'retryable' | 'non_retryable' | 'uncertain' | null;
    failureCode?: string | null;
    mutex?: boolean;
    createdAt?: Date;
  } = {},
) {
  const id = newId();
  const envId = o.envId === undefined ? (await lc.simEnvironment()).envId : o.envId;
  const status = o.status ?? 'queued';
  await db.operation.create({
    data: {
      id,
      organizationId: t.org.id,
      type: o.type ?? 'apply',
      status,
      environmentId: envId,
      projectId: project.id,
      planId: o.planId ?? null,
      analysisId: o.analysisId ?? null,
      requestedBy: `user:${t.developer.id}`,
      maxAttempts: 3,
      attemptCount: status === 'queued' ? 0 : 1,
      failureClass: o.failureClass ?? null,
      failureCode: o.failureCode ?? null,
      failureMessage: o.failureCode === undefined || o.failureCode === null ? null : 'It failed.',
      correlationId: newId(),
      ...(o.createdAt === undefined ? {} : { createdAt: o.createdAt }),
    },
  });
  if (o.mutex === true && envId !== null) {
    await db.environment.update({ where: { id: envId }, data: { activeOperationId: id } });
  }
  return { id, envId };
}

async function seedAnalysis(status: 'queued' | 'failed' = 'failed') {
  const snapshotId = newId();
  await db.repositorySnapshot.create({
    data: {
      id: snapshotId,
      organizationId: t.org.id,
      repositoryId: lc.repo.id,
      commitSha: newId().replaceAll('-', '').padEnd(40, '0').slice(0, 40),
      fileCount: 1,
      totalBytes: 1,
      treeDigest: 'd'.repeat(64),
    },
  });
  const id = newId();
  await db.analysis.create({
    data: {
      id,
      organizationId: t.org.id,
      projectId: project.id,
      snapshotId,
      status,
      analyzerVersion: '1.0.0',
      errorCode: status === 'failed' ? 'SOURCE_FETCH_FAILED' : null,
      completedAt: status === 'failed' ? new Date() : null,
    },
  });
  return id;
}

describe('GET /operations', () => {
  it('lists newest first with filters, multi-status and cursor pagination', async () => {
    const env = (await lc.simEnvironment()).envId;
    const base = Date.now() - 60_000;
    const a = await seedOp({ envId: env, type: 'prepare', status: 'succeeded', createdAt: new Date(base) });
    const b = await seedOp({ envId: env, type: 'apply', status: 'failed', createdAt: new Date(base + 1000) });
    const c = await seedOp({
      envId: env,
      type: 'apply',
      status: 'cancelled',
      createdAt: new Date(base + 2000),
    });
    const base1 = `${r.orgPath('/operations')}?environmentId=${env}`;

    const all = await t.viewer.agent.call('get', base1);
    expect(all.status).toBe(200);
    const items = (all.body as { items: { id: string }[] }).items;
    expect(items.map((i) => i.id)).toEqual([c.id, b.id, a.id]);
    for (const item of items) OperationDtoSchema.parse(item);

    const byType = await t.viewer.agent.call('get', `${base1}&type=prepare`);
    expect((byType.body as { items: { id: string }[] }).items.map((i) => i.id)).toEqual([a.id]);
    const byStatus = await t.viewer.agent.call('get', `${base1}&status=failed&status=cancelled`);
    expect((byStatus.body as { items: { id: string }[] }).items.map((i) => i.id)).toEqual([c.id, b.id]);
    const byProject = await t.viewer.agent.call('get', `${base1}&projectId=${project.id}`);
    expect((byProject.body as { items: unknown[] }).items).toHaveLength(3);

    const first = await t.viewer.agent.call('get', `${base1}&limit=2`);
    const page = first.body as { items: { id: string }[]; nextCursor: string | null };
    expect(page.items.map((i) => i.id)).toEqual([c.id, b.id]);
    expect(page.nextCursor).not.toBeNull();
    const second = await t.viewer.agent.call('get', `${base1}&limit=2&cursor=${page.nextCursor ?? ''}`);
    const rest = second.body as { items: { id: string }[]; nextCursor: string | null };
    expect(rest.items.map((i) => i.id)).toEqual([a.id]);
    expect(rest.nextCursor).toBeNull();
  });

  it('rejects an invalid filter and keeps other organizations out', async () => {
    const bad = await t.viewer.agent.call('get', `${r.orgPath('/operations')}?status=nope`);
    expect(bad.status).toBe(400);
    const stranger = await t.stranger.agent.call('get', r.orgPath('/operations'));
    expect([403, 404]).toContain(stranger.status);
  });
});

describe('GET /operations/{operationId}', () => {
  it('returns the operation with its failure, requester and null result', async () => {
    const op = await seedOp({ status: 'failed', failureClass: 'non_retryable', failureCode: 'BUILD_FAILED' });
    const res = await t.viewer.agent.call('get', opPath(op.id));
    expect(res.status).toBe(200);
    const dto = OperationDtoSchema.parse(res.body);
    expect(dto).toMatchObject({
      id: op.id,
      type: 'apply',
      status: 'failed',
      failure: { code: 'BUILD_FAILED', class: 'non_retryable', message: 'It failed.' },
      requestedBy: { kind: 'user', id: t.developer.id },
      result: null,
    });
  });

  it('answers 404 for an unknown id and for an operation of another organization', async () => {
    expect((await t.viewer.agent.call('get', opPath(newId()))).status).toBe(404);
    const op = await seedOp();
    expect((await t.stranger.agent.call('get', `/v1/orgs/${t.otherOrg.id}/operations/${op.id}`)).status).toBe(
      404,
    );
    expect((await t.viewer.agent.call('get', opPath('not-a-uuid'))).status).toBe(400);
  });
});

describe('POST /operations/{operationId}/cancel', () => {
  it('a queued operation is cancelled at once and releases the mutex', async () => {
    const op = await seedOp({ type: 'reconcile', status: 'queued', mutex: true });
    const res = await t.developer.agent.call('post', opPath(op.id, '/cancel'));
    expect(res.status).toBe(200);
    expect(OperationDtoSchema.parse(res.body).status).toBe('cancelled');
    expect((await envRow(op.envId ?? '')).activeOperationId).toBeNull();
    expect((await t.audit('operation.cancel_requested')).length).toBeGreaterThan(0);
  });

  it('a retry_wait operation is cancelled at once', async () => {
    const op = await seedOp({ type: 'prepare', status: 'retry_wait', mutex: true });
    const res = await t.developer.agent.call('post', opPath(op.id, '/cancel'));
    expect(OperationDtoSchema.parse(res.body).status).toBe('cancelled');
  });

  it('a running operation becomes cancel_requested and keeps the mutex', async () => {
    const op = await seedOp({ type: 'apply', status: 'running', mutex: true });
    const res = await t.developer.agent.call('post', opPath(op.id, '/cancel'));
    expect(res.status).toBe(200);
    const dto = OperationDtoSchema.parse(res.body);
    expect(dto.status).toBe('cancel_requested');
    expect(dto.cancelRequestedAt).not.toBeNull();
    expect((await envRow(op.envId ?? '')).activeOperationId).toBe(op.id);
  });

  it('an operation already in cancel_requested is returned unchanged', async () => {
    const op = await seedOp({ type: 'prepare', status: 'cancel_requested', mutex: true });
    const before = (await opRow(op.id)).updatedAt;
    const res = await t.developer.agent.call('post', opPath(op.id, '/cancel'));
    expect(res.status).toBe(200);
    expect(OperationDtoSchema.parse(res.body).status).toBe('cancel_requested');
    expect((await opRow(op.id)).updatedAt).toEqual(before);
  });

  it.each(['queued', 'running', 'retry_wait', 'cancel_requested'] as const)(
    'a destroy in %s cannot be cancelled',
    async (status) => {
      const op = await seedOp({ type: 'destroy', status, mutex: true });
      const res = await t.developer.agent.call('post', opPath(op.id, '/cancel'));
      expect(res.status).toBe(409);
      expect(errorOf(res).code).toBe('OPERATION_NOT_CANCELLABLE');
      expect((await opRow(op.id)).status).toBe(status);
    },
  );

  it.each(['succeeded', 'failed', 'cancelled', 'outcome_unknown'] as const)(
    'a %s operation cannot be cancelled',
    async (status) => {
      const op = await seedOp({ status, failureClass: status === 'failed' ? 'retryable' : null });
      const res = await t.developer.agent.call('post', opPath(op.id, '/cancel'));
      expect(res.status).toBe(409);
      expect(errorOf(res).code).toBe('OPERATION_NOT_CANCELLABLE');
    },
  );

  it('cancelling a waiting prepare moves its plan from preparing to cancelled and releases the plan slot', async () => {
    const { envId, revisionId } = await lc.simEnvironment();
    const planId = newId();
    await db.plan.create({
      data: {
        id: planId,
        organizationId: t.org.id,
        environmentId: envId,
        specRevisionId: revisionId,
        action: 'create',
        status: 'preparing',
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
    await db.environment.update({ where: { id: envId }, data: { openPlanId: planId } });
    const op = await seedOp({ type: 'prepare', status: 'queued', envId, planId, mutex: true });
    const res = await t.developer.agent.call('post', opPath(op.id, '/cancel'));
    expect(res.status).toBe(200);
    expect((await db.plan.findUniqueOrThrow({ where: { id: planId } })).status).toBe('cancelled');
    const env = await envRow(envId);
    expect([env.activeOperationId, env.openPlanId]).toEqual([null, null]);
  });

  it('cancelling a waiting analyze sets its analysis to failed with CANCELLED', async () => {
    const analysisId = await seedAnalysis('queued');
    const op = await seedOp({ type: 'analyze', status: 'queued', envId: null, analysisId });
    const res = await t.developer.agent.call('post', opPath(op.id, '/cancel'));
    expect(res.status).toBe(200);
    const analysis = await db.analysis.findUniqueOrThrow({ where: { id: analysisId } });
    expect([analysis.status, analysis.errorCode]).toEqual(['failed', 'CANCELLED']);
    expect(analysis.completedAt).not.toBeNull();
  });

  it('a running analyze leaves its analysis alone', async () => {
    const analysisId = await seedAnalysis('queued');
    const op = await seedOp({ type: 'analyze', status: 'running', envId: null, analysisId });
    await t.developer.agent.call('post', opPath(op.id, '/cancel'));
    expect((await db.analysis.findUniqueOrThrow({ where: { id: analysisId } })).status).toBe('queued');
  });

  it('refuses viewers (403) and answers 404 for an unknown operation', async () => {
    const op = await seedOp({ status: 'queued', mutex: true });
    expect((await t.viewer.agent.call('post', opPath(op.id, '/cancel'))).status).toBe(403);
    expect((await opRow(op.id)).status).toBe('queued');
    expect((await t.developer.agent.call('post', opPath(newId(), '/cancel'))).status).toBe(404);
  });
});

describe('POST /operations/{operationId}/retry', () => {
  const retryable = {
    status: 'failed',
    failureClass: 'retryable',
    failureCode: 'SOURCE_FETCH_FAILED',
  } as const;

  it('T-LIFE-15 retries only analyze, destroy and reconcile that failed with a retryable class', async () => {
    const analysisId = await seedAnalysis('failed');
    const analyze = await seedOp({ type: 'analyze', envId: null, analysisId, ...retryable });
    const destroy = await seedOp({ type: 'destroy', ...retryable, failureCode: 'TF_DESTROY_FAILED' });
    const reconcile = await seedOp({ type: 'reconcile', ...retryable });
    for (const op of [analyze, destroy, reconcile]) {
      const res = await t.developer.agent.call('post', opPath(op.id, '/retry'));
      expect(res.status, op.id).toBe(202);
      const created = OperationDtoSchema.parse((res.body as { operation: unknown }).operation);
      expect(created.id).not.toBe(op.id);
      expect(created).toMatchObject({
        status: 'queued',
        attemptCount: 0,
        result: { retryOfOperationId: op.id },
        requestedBy: { kind: 'user', id: t.developer.id },
      });
    }

    const refused: [string, Awaited<ReturnType<typeof seedOp>>][] = [
      ['prepare failed retryable', await seedOp({ type: 'prepare', ...retryable })],
      ['apply failed retryable', await seedOp({ type: 'apply', ...retryable })],
      [
        'destroy outcome_unknown',
        await seedOp({ type: 'destroy', status: 'outcome_unknown', failureClass: 'uncertain' }),
      ],
      ['reconcile outcome_unknown', await seedOp({ type: 'reconcile', status: 'outcome_unknown' })],
      [
        'destroy failed non_retryable',
        await seedOp({
          type: 'destroy',
          status: 'failed',
          failureClass: 'non_retryable',
          failureCode: 'DESTROY_OWNERSHIP_VIOLATION',
        }),
      ],
      ['reconcile cancelled', await seedOp({ type: 'reconcile', status: 'cancelled' })],
      ['analyze succeeded', await seedOp({ type: 'analyze', envId: null, status: 'succeeded' })],
      ['reconcile queued', await seedOp({ type: 'reconcile', status: 'queued' })],
    ];
    for (const [name, op] of refused) {
      const res = await t.developer.agent.call('post', opPath(op.id, '/retry'));
      expect(res.status, name).toBe(409);
      expect(errorOf(res).code, name).toBe('OPERATION_NOT_RETRYABLE');
    }
  });

  it('retrying a destroy takes the environment mutex and queues one outbox row', async () => {
    const op = await seedOp({ type: 'destroy', ...retryable, failureCode: 'TF_DESTROY_FAILED' });
    const res = await t.developer.agent.call('post', opPath(op.id, '/retry'));
    expect(res.status).toBe(202);
    const created = OperationDtoSchema.parse((res.body as { operation: unknown }).operation);
    expect(created).toMatchObject({ type: 'destroy', maxAttempts: 4, environmentId: op.envId });
    expect((await envRow(op.envId ?? '')).activeOperationId).toBe(created.id);
    const rows = await db.outboxMessage.findMany({ where: { organizationId: t.org.id } });
    expect(
      rows.filter((x) => (x.payload as { operationId: string }).operationId === created.id),
    ).toHaveLength(1);
    expect((await t.audit('operation.retry_requested')).length).toBeGreaterThan(0);
    // The old operation is unchanged.
    expect((await opRow(op.id)).status).toBe('failed');
  });

  it('retrying an analyze queues a new analyze for the same analysis and resets the analysis', async () => {
    const analysisId = await seedAnalysis('failed');
    const op = await seedOp({ type: 'analyze', envId: null, analysisId, ...retryable });
    const res = await t.developer.agent.call('post', opPath(op.id, '/retry'));
    const created = OperationDtoSchema.parse((res.body as { operation: unknown }).operation);
    expect(created).toMatchObject({ type: 'analyze', analysisId, environmentId: null, maxAttempts: 3 });
    const analysis = await db.analysis.findUniqueOrThrow({ where: { id: analysisId } });
    expect([analysis.status, analysis.errorCode, analysis.completedAt, analysis.operationId]).toEqual([
      'queued',
      null,
      null,
      created.id,
    ]);
    const rows = await db.outboxMessage.findMany({ where: { organizationId: t.org.id } });
    expect(
      rows.filter((x) => (x.payload as { operationId: string }).operationId === created.id),
    ).toHaveLength(1);
  });

  it('answers 409 ENVIRONMENT_BUSY when another operation holds the mutex, and creates nothing', async () => {
    const env = (await lc.simEnvironment()).envId;
    await seedOp({ envId: env, type: 'reconcile', status: 'running', mutex: true });
    const failed = await seedOp({ envId: env, type: 'reconcile', ...retryable });
    const before = await db.operation.count({ where: { environmentId: env } });
    const res = await t.developer.agent.call('post', opPath(failed.id, '/retry'));
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('ENVIRONMENT_BUSY');
    expect(await db.operation.count({ where: { environmentId: env } })).toBe(before);
  });

  it('repeats the same Idempotency-Key as one new operation', async () => {
    const op = await seedOp({ type: 'reconcile', ...retryable });
    const key = `retry-${newId()}`;
    const first = await t.developer.agent.call('post', opPath(op.id, '/retry')).set('Idempotency-Key', key);
    const second = await t.developer.agent.call('post', opPath(op.id, '/retry')).set('Idempotency-Key', key);
    expect([first.status, second.status]).toEqual([202, 202]);
    expect((second.body as { operation: { id: string } }).operation.id).toBe(
      (first.body as { operation: { id: string } }).operation.id,
    );
    expect(await db.operation.count({ where: { environmentId: op.envId, type: 'reconcile' } })).toBe(2);
  });

  it('refuses viewers (403) and answers 404 for an unknown operation', async () => {
    const op = await seedOp({ type: 'reconcile', ...retryable });
    expect((await t.viewer.agent.call('post', opPath(op.id, '/retry'))).status).toBe(403);
    expect((await t.developer.agent.call('post', opPath(newId(), '/retry'))).status).toBe(404);
  });
});

describe('rate-limit classes', () => {
  it('puts the operation routes in the session or key class, never in the auth class', () => {
    const mine = registeredRoutes().filter((route) => /\/operations(\/|$)/.test(route.path));
    expect(mine).toHaveLength(7); // list, get, logs, cancel, retry, and create and list diagnoses (CF-072)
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
