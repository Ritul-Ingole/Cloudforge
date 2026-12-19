import { ErrorEnvelopeSchema, OperationDtoSchema } from '@cloudforge/contracts';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { registeredRoutes } from '../src/http/route.js';
import { setupLifecycle } from './helpers/lifecycle.js';

const lc = await setupLifecycle('rec');
const { r, t, db } = lc;

afterAll(async () => {
  await r.close();
});

const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const reconcilePath = (id: string) => r.orgPath(`/environments/${id}/reconcile`);
const operationOf = (res: Response) =>
  OperationDtoSchema.parse((res.body as { operation: unknown }).operation);

/** A fresh environment created through the API. */
async function freshEnv(): Promise<string> {
  return (await lc.simEnvironment()).envId;
}

describe('POST /environments/{id}/reconcile', () => {
  it('queues a reconcile with reason admin for an owner, and audits the request', async () => {
    const id = await freshEnv();
    const res = await t.owner.agent.call('post', reconcilePath(id));
    expect(res.status).toBe(202);
    const op = operationOf(res);
    expect(op).toMatchObject({ type: 'reconcile', status: 'queued' });
    const row = await db.operation.findUniqueOrThrow({ where: { id: op.id } });
    expect(row).toMatchObject({ reason: 'admin', environmentId: id, requestedBy: `user:${t.owner.id}` });
    expect((await db.environment.findUniqueOrThrow({ where: { id } })).activeOperationId).toBe(op.id);
    const audit = await t.audit('operation.reconcile_requested');
    expect(audit.some((a) => a.metadata['environmentId'] === id)).toBe(true);
  });

  it('is allowed for an admin and refused for developers and viewers (403)', async () => {
    const id = await freshEnv();
    expect((await t.developer.agent.call('post', reconcilePath(id))).status).toBe(403);
    expect((await t.viewer.agent.call('post', reconcilePath(id))).status).toBe(403);
    expect((await t.admin.agent.call('post', reconcilePath(id))).status).toBe(202);
  });

  it('is refused for an API key (403), whatever its scopes', async () => {
    const id = await freshEnv();
    const secret = await t.apiKeySecret();
    const res = await request(r.h.app).post(reconcilePath(id)).set('Authorization', `Bearer ${secret}`);
    expect(res.status).toBe(403);
    expect(await db.operation.count({ where: { environmentId: id } })).toBe(0);
  });

  it('answers ENVIRONMENT_BUSY while an operation is active (409)', async () => {
    const id = await freshEnv();
    expect((await t.owner.agent.call('post', reconcilePath(id))).status).toBe(202);
    const again = await t.owner.agent.call('post', reconcilePath(id));
    expect(again.status).toBe(409);
    expect(errorOf(again).code).toBe('ENVIRONMENT_BUSY');
  });

  it('answers ENVIRONMENT_STATE_INVALID for a deleted environment (409)', async () => {
    const id = await freshEnv();
    await db.environment.update({ where: { id }, data: { status: 'deleted', deletedAt: new Date() } });
    const res = await t.owner.agent.call('post', reconcilePath(id));
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('ENVIRONMENT_STATE_INVALID');
  });

  it('answers 404 for an unknown environment', async () => {
    const res = await t.owner.agent.call('post', reconcilePath('018f0000-0000-7000-8000-000000000000'));
    expect(res.status).toBe(404);
  });

  it('repeats the same Idempotency-Key as one operation', async () => {
    const id = await freshEnv();
    const key = `rec-${id}`;
    const first = await t.owner.agent.call('post', reconcilePath(id)).set('Idempotency-Key', key);
    const second = await t.owner.agent.call('post', reconcilePath(id)).set('Idempotency-Key', key);
    expect(first.status).toBe(202);
    expect(second.status).toBe(202);
    expect(operationOf(second).id).toBe(operationOf(first).id);
    expect(await db.operation.count({ where: { environmentId: id, type: 'reconcile' } })).toBe(1);
  });

  it('is registered as an idempotent session route with the operations.reconcile permission', () => {
    const route = registeredRoutes().find((x) => x.path === '/v1/orgs/:orgId/environments/:envId/reconcile');
    expect(route).toMatchObject({ method: 'post', permission: 'operations.reconcile' });
  });
});
