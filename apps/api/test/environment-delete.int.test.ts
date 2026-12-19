import { DEFAULT_ORG_POLICY, ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { setupLifecycle } from './helpers/lifecycle.js';

const lc = await setupLifecycle('del');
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

const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const envPath = (id: string, rest = '') => r.orgPath(`/environments/${id}${rest}`);
const envRow = (id: string) => db.environment.findUniqueOrThrow({ where: { id } });
const setStatus = (id: string, status: 'needs_intervention') =>
  db.environment.update({
    where: { id },
    data: { status, needsInterventionReason: 'TF_DESTROY_FAILED' },
  });

/** An environment created by `agent`, still pending (nothing was ever applied). */
async function envBy(agent: typeof t.developer.agent): Promise<{ id: string }> {
  const spec = await lc.createSpec();
  const res = await agent.call('post', r.orgPath('/environments'), {
    projectId: lc.project.id,
    name: lc.next('env'),
    specId: spec.specId,
    ref: { type: 'branch', name: 'main' },
  });
  expect(res.status).toBe(201);
  return res.body as { id: string };
}

/** A destroy-ready environment: `needs_intervention`, so only a forced destroy acts on it. */
async function interventionEnv(agent = t.developer.agent): Promise<{ id: string }> {
  const env = await envBy(agent);
  await setStatus(env.id, 'needs_intervention');
  return env;
}

/** Attaches a queued operation to the environment, the way a running operation holds the mutex. */
async function holdMutex(envId: string): Promise<void> {
  const operationId = newId();
  await db.operation.create({
    data: {
      id: operationId,
      organizationId: t.org.id,
      type: 'reconcile',
      status: 'queued',
      environmentId: envId,
      projectId: lc.project.id,
      requestedBy: 'system:test',
      maxAttempts: 3,
      correlationId: newId(),
    },
  });
  await db.environment.update({ where: { id: envId }, data: { activeOperationId: operationId } });
}

describe('DELETE /environments/{id}', () => {
  it('a pending environment with nothing applied is deleted at once', async () => {
    const env = await envBy(t.developer.agent);
    const res = await t.developer.agent.call('delete', envPath(env.id));
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ environment: { id: env.id, status: 'deleted' }, operation: null });
    const row = await envRow(env.id);
    expect(row.deletedAt).not.toBeNull();
    expect(row.nameKey).toBe(`${row.name}~${row.id}`);
    expect(row.deleteReason).toBe('manual');
  });

  it('T-LIFE-11: a delete while the prepare waits cancels it and supersedes the plan', async () => {
    const env = await envBy(t.developer.agent);
    const planned = await t.developer.agent.call('post', envPath(env.id, '/plans'), {});
    expect(planned.status).toBe(201);
    const planId = (planned.body as { id: string }).id;

    const res = await t.developer.agent.call('delete', envPath(env.id));
    expect(res.status).toBe(202);
    expect((res.body as { operation: unknown }).operation).toBeNull();
    expect((await envRow(env.id)).status).toBe('deleted');
    expect((await db.plan.findUniqueOrThrow({ where: { id: planId } })).status).toBe('superseded');
    const prepare = await db.operation.findFirstOrThrow({ where: { planId, type: 'prepare' } });
    expect(prepare.status).toBe('cancelled');
  });

  it('a developer may not delete an environment created by someone else (403)', async () => {
    const env = await envBy(t.owner.agent);
    const res = await t.developer.agent.call('delete', envPath(env.id));
    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe('FORBIDDEN');
    expect((await envRow(env.id)).deletedAt).toBeNull();
  });

  it('an API key may delete any environment of the organization', async () => {
    const env = await envBy(t.developer.agent);
    const secret = await t.apiKeySecret();
    const res = await request(r.h.app).delete(envPath(env.id)).set('Authorization', `Bearer ${secret}`);
    expect(res.status).toBe(202);
    expect((await envRow(env.id)).deleteReason).toBe('api');
  });

  it('a needs_intervention environment refuses a plain delete (409); only force-destroy acts', async () => {
    const env = await interventionEnv();
    const res = await t.developer.agent.call('delete', envPath(env.id));
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('ENVIRONMENT_STATE_INVALID');
    expect((await envRow(env.id)).status).toBe('needs_intervention');
  });

  it('repeating the delete while a destroy runs returns the same operation (202)', async () => {
    const env = await interventionEnv(t.owner.agent);
    const forced = await t.owner.agent.call('post', envPath(env.id, '/force-destroy'), {
      confirmName: (await envRow(env.id)).name,
    });
    expect(forced.status).toBe(202);
    const operationId = (forced.body as { operation: { id: string } }).operation.id;

    const again = await t.owner.agent.call('delete', envPath(env.id));
    expect(again.status).toBe(202);
    expect((again.body as { operation: { id: string } }).operation.id).toBe(operationId);
  });
});

describe('POST /environments/{id}/force-destroy', () => {
  it('is refused to developers and to API keys (403)', async () => {
    const env = await interventionEnv();
    const dev = await t.developer.agent.call('post', envPath(env.id, '/force-destroy'), {
      confirmName: (await envRow(env.id)).name,
    });
    expect(dev.status).toBe(403);

    const secret = await t.apiKeySecret();
    const key = await request(r.h.app)
      .post(envPath(env.id, '/force-destroy'))
      .set('Authorization', `Bearer ${secret}`)
      .send({ confirmName: (await envRow(env.id)).name });
    expect(key.status).toBe(403);
    expect((await envRow(env.id)).status).toBe('needs_intervention');
  });

  it('requires confirmName to equal the environment name (400)', async () => {
    const env = await interventionEnv();
    const res = await t.owner.agent.call('post', envPath(env.id, '/force-destroy'), { confirmName: 'nope' });
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    expect((await envRow(env.id)).status).toBe('needs_intervention');
  });

  it('refuses an environment with an active operation (409 ENVIRONMENT_BUSY)', async () => {
    const env = await interventionEnv();
    await holdMutex(env.id);
    const res = await t.owner.agent.call('post', envPath(env.id, '/force-destroy'), {
      confirmName: (await envRow(env.id)).name,
    });
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('ENVIRONMENT_BUSY');
  });

  it('queues a destroy that cancel refuses (409 OPERATION_NOT_CANCELLABLE)', async () => {
    const env = await interventionEnv();
    const res = await t.owner.agent.call('post', envPath(env.id, '/force-destroy'), {
      confirmName: (await envRow(env.id)).name,
    });
    expect(res.status).toBe(202);
    const body = res.body as { environment: { status: string }; operation: { id: string; type: string } };
    expect(body.operation.type).toBe('destroy');
    expect(body.environment.status).toBe('deleting');

    const cancel = await t.owner.agent.call('post', r.orgPath(`/operations/${body.operation.id}/cancel`), {});
    expect(cancel.status).toBe(409);
    expect(errorOf(cancel).code).toBe('OPERATION_NOT_CANCELLABLE');
  });
});

describe('POST /environments/{id}/extend (T-LIFE-14)', () => {
  it('allows the configured number of extensions, then refuses (422 TTL_EXTENSION_EXCEEDS_LIMIT)', async () => {
    const env = await envBy(t.developer.agent);
    for (let i = 1; i <= 3; i += 1) {
      const res = await t.developer.agent.call('post', envPath(env.id, '/extend'), { hours: 1 });
      expect(res.status).toBe(200);
      expect((await envRow(env.id)).extensionCount).toBe(i);
    }
    const over = await t.developer.agent.call('post', envPath(env.id, '/extend'), { hours: 1 });
    expect(over.status).toBe(422);
    expect(errorOf(over).code).toBe('TTL_EXTENSION_EXCEEDS_LIMIT');
    expect((await envRow(env.id)).extensionCount).toBe(3);
  });

  it('refuses more than 72 hours at once and fewer than 1 (422 and 400)', async () => {
    const env = await envBy(t.developer.agent);
    const long = await t.developer.agent.call('post', envPath(env.id, '/extend'), { hours: 73 });
    expect(long.status).toBe(422);
    expect(errorOf(long).code).toBe('TTL_EXTENSION_EXCEEDS_LIMIT');
    const zero = await t.developer.agent.call('post', envPath(env.id, '/extend'), { hours: 0 });
    expect(zero.status).toBe(400);
  });

  it('keeps the lifetime from creation within the policy limit', async () => {
    const env = await envBy(t.developer.agent);
    const row = await envRow(env.id);
    const lifetime = row.ttlHours + 2;
    await db.orgPolicy.update({
      where: { organizationId: t.org.id },
      data: {
        settings: {
          ...DEFAULT_ORG_POLICY,
          quotas: { maxActiveEnvironments: { simulated: 500, local_docker: 500, aws: 500 } },
          maxLifetimeHours: lifetime,
        },
      },
    });
    try {
      const first = await t.developer.agent.call('post', envPath(env.id, '/extend'), { hours: 1 });
      expect(first.status).toBe(200);
      const second = await t.developer.agent.call('post', envPath(env.id, '/extend'), { hours: 2 });
      expect(second.status).toBe(422);
      expect(errorOf(second).code).toBe('TTL_EXTENSION_EXCEEDS_LIMIT');
    } finally {
      await db.orgPolicy.update({
        where: { organizationId: t.org.id },
        data: {
          settings: {
            ...DEFAULT_ORG_POLICY,
            quotas: { maxActiveEnvironments: { simulated: 500, local_docker: 500, aws: 500 } },
          },
        },
      });
    }
  });

  it('is refused while the environment is being deleted (409 ENVIRONMENT_STATE_INVALID)', async () => {
    const env = await interventionEnv();
    const forced = await t.owner.agent.call('post', envPath(env.id, '/force-destroy'), {
      confirmName: (await envRow(env.id)).name,
    });
    expect(forced.status).toBe(202);
    const res = await t.developer.agent.call('post', envPath(env.id, '/extend'), { hours: 1 });
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('ENVIRONMENT_STATE_INVALID');
  });
});
