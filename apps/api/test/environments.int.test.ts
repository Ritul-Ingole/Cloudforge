import { DEFAULT_ORG_POLICY, EnvironmentDtoSchema, ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { newId } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { setupLifecycle, specYaml } from './helpers/lifecycle.js';

const lc = await setupLifecycle('en');
const { r, t, project, db } = lc;

afterAll(async () => {
  await r.close();
});

const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const envPath = (suffix = '') => r.orgPath(`/environments${suffix}`);
const ref = { type: 'branch', name: 'main' };

async function setSimQuota(limit: number): Promise<void> {
  await db.orgPolicy.update({
    where: { organizationId: t.org.id },
    data: {
      settings: {
        ...DEFAULT_ORG_POLICY,
        quotas: {
          maxActiveEnvironments: { ...DEFAULT_ORG_POLICY.quotas.maxActiveEnvironments, simulated: limit },
        },
      },
    },
  });
}

describe('POST /environments', () => {
  it('creates a pending environment from the spec target and TTL, with an event and an audit row', async () => {
    const { specId } = await lc.createSpec('notes-sim.yaml');
    const res = await t.developer.agent.call('post', envPath(), {
      projectId: project.id,
      name: 'first-env',
      specId,
      ref,
    });
    expect(res.status).toBe(201);
    const dto = EnvironmentDtoSchema.parse(res.body);
    expect(dto).toMatchObject({
      name: 'first-env',
      status: 'pending',
      statusLabel: 'Not deployed',
      target: { id: lc.sim.id, name: 'sim', kind: 'simulated' },
      spec: { id: specId },
      ref: { type: 'branch', name: 'main', pullRequestNumber: null },
      ttlHours: 4,
      endpoints: [],
      activeOperationId: null,
      openPlanId: null,
      cost: null,
      updateAvailable: false,
      version: 1,
      createdBy: { kind: 'user', id: t.developer.id },
    });
    expect(Date.parse(dto.expiresAt) - Date.parse(dto.createdAt)).toBeGreaterThan(3.9 * 3_600_000);
    const events = await db.domainEvent.findMany({ where: { environmentId: dto.id } });
    expect(events.map((e) => e.type)).toEqual(['environment.created']);
    expect((await t.audit('environment.created')).length).toBeGreaterThan(0);
  });

  it('answers 409 for a taken name, 400 for a bad name or pull request ref, 404 for unknown project or spec', async () => {
    const { specId } = await lc.createSpec('notes-sim.yaml');
    const base = { projectId: project.id, specId, ref };
    await t.developer.agent.call('post', envPath(), { ...base, name: 'taken' });
    expect(errorOf(await t.developer.agent.call('post', envPath(), { ...base, name: 'taken' })).code).toBe(
      'CONFLICT',
    );
    expect((await t.developer.agent.call('post', envPath(), { ...base, name: 'Bad_Name' })).status).toBe(400);
    expect(
      (
        await t.developer.agent.call('post', envPath(), {
          ...base,
          name: 'pr-bad',
          ref: { type: 'pull_request', name: 'abc' },
        })
      ).status,
    ).toBe(400);
    expect(
      (await t.developer.agent.call('post', envPath(), { ...base, name: 'no-project', projectId: newId() }))
        .status,
    ).toBe(404);
    expect(
      (await t.developer.agent.call('post', envPath(), { ...base, name: 'no-spec', specId: newId() })).status,
    ).toBe(404);
  });

  it('stores a pull request number and refuses a spec that belongs to another project', async () => {
    const { specId } = await lc.createSpec('notes-sim.yaml');
    const pr = await t.developer.agent.call('post', envPath(), {
      projectId: project.id,
      name: 'pr-42',
      specId,
      ref: { type: 'pull_request', name: '42' },
    });
    expect(pr.status).toBe(201);
    expect((pr.body as { ref: unknown }).ref).toEqual({
      type: 'pull_request',
      name: '42',
      pullRequestNumber: 42,
    });
    const other = (
      await t.developer.agent.call('post', r.orgPath('/projects'), {
        repositoryId: lc.repo.id,
        name: 'Elsewhere',
      })
    ).body as { id: string };
    const wrong = await t.developer.agent.call('post', envPath(), {
      projectId: other.id,
      name: 'wrong-proj',
      specId,
      ref,
    });
    expect(wrong.status).toBe(404);
  });

  it('refuses viewers (403) and a spec revision that does not exist (404)', async () => {
    const { specId } = await lc.createSpec('notes-sim.yaml');
    const body = { projectId: project.id, name: 'viewer-env', specId, ref };
    expect((await t.viewer.agent.call('post', envPath(), body)).status).toBe(403);
    expect((await t.developer.agent.call('post', envPath(), { ...body, specRevision: 9 })).status).toBe(404);
  });

  it('enforces the quota per target kind (policy quota 1)', async () => {
    const quota = await setupLifecycle('qu');
    await quota.h.td.db.orgPolicy.update({
      where: { organizationId: quota.t.org.id },
      data: {
        settings: {
          ...DEFAULT_ORG_POLICY,
          quotas: {
            maxActiveEnvironments: { ...DEFAULT_ORG_POLICY.quotas.maxActiveEnvironments, simulated: 1 },
          },
        },
      },
    });
    try {
      const { specId } = await quota.createSpec('notes-sim.yaml');
      const body = { projectId: quota.project.id, specId, ref };
      const first = await quota.t.developer.agent.call('post', quota.r.orgPath('/environments'), {
        ...body,
        name: 'one',
      });
      expect(first.status).toBe(201);
      const second = await quota.t.developer.agent.call('post', quota.r.orgPath('/environments'), {
        ...body,
        name: 'two',
      });
      expect(second.status).toBe(422);
      expect(errorOf(second).code).toBe('QUOTA_EXCEEDED');
      expect(await quota.h.td.db.environment.count({ where: { organizationId: quota.t.org.id } })).toBe(1);
    } finally {
      await quota.r.close();
    }
  });

  it('refuses an aws target that is not live-enabled (422) until it is enabled', async () => {
    const { specId } = await lc.createSpec('notes-aws.yaml');
    const body = { projectId: project.id, specId, ref, name: 'aws-env' };
    const refused = await t.developer.agent.call('post', envPath(), body);
    expect(refused.status).toBe(422);
    expect(errorOf(refused).code).toBe('TARGET_NOT_ENABLED');
    await db.deploymentTarget.update({ where: { id: lc.aws.id }, data: { liveEnabled: true } });
    try {
      const ok = await t.developer.agent.call('post', envPath(), body);
      expect(ok.status).toBe(201);
      expect(ok.body).toMatchObject({ target: { kind: 'aws' }, ttlHours: 2 });
    } finally {
      await db.deploymentTarget.update({ where: { id: lc.aws.id }, data: { liveEnabled: false } });
    }
  });

  it('refuses a disabled target (422)', async () => {
    const { specId } = await lc.createSpec('notes-sim.yaml');
    await db.deploymentTarget.update({ where: { id: lc.sim.id }, data: { enabled: false } });
    try {
      const res = await t.developer.agent.call('post', envPath(), {
        projectId: project.id,
        specId,
        ref,
        name: 'off-target',
      });
      expect(errorOf(res).code).toBe('TARGET_NOT_ENABLED');
    } finally {
      await db.deploymentTarget.update({ where: { id: lc.sim.id }, data: { enabled: true } });
    }
  });
});

describe('reading environments', () => {
  it('gets, lists with filters and sort, and pages with a cursor', async () => {
    await setSimQuota(50);
    const a = await lc.simEnvironment();
    const b = await lc.simEnvironment();
    const one = await t.viewer.agent.call('get', envPath(`/${a.envId}`));
    expect(one.status).toBe(200);
    expect(EnvironmentDtoSchema.parse(one.body).id).toBe(a.envId);

    const byStatus = await t.viewer.agent.call('get', `${envPath()}?status=pending&status=failed&limit=100`);
    expect((byStatus.body as { items: { id: string }[] }).items.map((i) => i.id)).toEqual(
      expect.arrayContaining([a.envId, b.envId]),
    );
    const none = await t.viewer.agent.call('get', `${envPath()}?status=ready`);
    expect((none.body as { items: unknown[] }).items).toEqual([]);
    const prefix = await t.viewer.agent.call('get', `${envPath()}?q=${(one.body as { name: string }).name}`);
    expect((prefix.body as { items: { id: string }[] }).items.map((i) => i.id)).toContain(a.envId);

    const names = await t.viewer.agent.call('get', `${envPath()}?sort=name&limit=100`);
    const sorted = (names.body as { items: { name: string }[] }).items.map((i) => i.name);
    expect(sorted).toEqual([...sorted].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));

    const first = await t.viewer.agent.call('get', `${envPath()}?limit=2`);
    const page = first.body as { items: { id: string }[]; nextCursor: string | null };
    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).not.toBeNull();
    const next = await t.viewer.agent.call('get', `${envPath()}?limit=2&cursor=${page.nextCursor ?? ''}`);
    const ids = new Set(page.items.map((i) => i.id));
    for (const item of (next.body as typeof page).items) expect(ids.has(item.id)).toBe(false);
    expect((await t.viewer.agent.call('get', `${envPath()}?status=nonsense`)).status).toBe(400);
  });

  it('hides deleted environments unless asked', async () => {
    const gone = await lc.simEnvironment();
    await db.environment.update({
      where: { id: gone.envId },
      data: { status: 'deleted', deletedAt: new Date(), nameKey: `${gone.envId}-x` },
    });
    const hidden = await t.viewer.agent.call('get', `${envPath()}?limit=100`);
    expect((hidden.body as { items: { id: string }[] }).items.map((i) => i.id)).not.toContain(gone.envId);
    const shown = await t.viewer.agent.call('get', `${envPath()}?limit=100&includeDeleted=true`);
    expect((shown.body as { items: { id: string }[] }).items.map((i) => i.id)).toContain(gone.envId);
  });

  it('lists resources and events of an environment', async () => {
    const env = await lc.simEnvironment();
    await db.resource.create({
      data: {
        id: newId(),
        organizationId: t.org.id,
        environmentId: env.envId,
        address: 'sim_web.web',
        resourceType: 'sim_service',
        component: 'web',
        status: 'present',
        attributes: { port: 3000 },
      },
    });
    const resources = await t.viewer.agent.call('get', envPath(`/${env.envId}/resources`));
    expect(resources.body).toEqual([
      {
        address: 'sim_web.web',
        resourceType: 'sim_service',
        component: 'web',
        status: 'present',
        providerId: null,
        attributes: { port: 3000 },
        lastObservedAt: null,
      },
    ]);
    const events = await t.viewer.agent.call('get', envPath(`/${env.envId}/events`));
    const body = events.body as {
      items: { type: string; sequence: number; source: string }[];
      nextAfterSeq: number | null;
    };
    expect(body.items.map((e) => e.type)).toEqual(['environment.created']);
    expect(body.items[0]).toMatchObject({ source: 'cloudforge', schemaVersion: 1 });
    const after = await t.viewer.agent.call(
      'get',
      `${envPath(`/${env.envId}/events`)}?afterSeq=${String(body.items[0]?.sequence ?? 0)}`,
    );
    expect((after.body as typeof body).items).toEqual([]);
    expect((await t.viewer.agent.call('get', `${envPath(`/${env.envId}/events`)}?limit=500`)).status).toBe(
      400,
    );
  });

  it('T-SEC-01 an environment of another organization is 404 on every read', async () => {
    const env = await lc.simEnvironment();
    const other = `/v1/orgs/${t.otherOrg.id}/environments`;
    for (const suffix of ['', '/resources', '/events']) {
      expect((await t.stranger.agent.call('get', `${other}/${env.envId}${suffix}`)).status, suffix).toBe(404);
    }
    const mine = await t.stranger.agent.call('get', other);
    expect((mine.body as { items: unknown[] }).items).toEqual([]);
  });

  it('uses the spec file of the revision requested (specRevision 1) for TTL', async () => {
    const { specId } = await lc.createSpec('notes-sim.yaml');
    await t.developer.agent.call('post', r.orgPath(`/specs/${specId}/revisions`), {
      baseRevision: 1,
      contentYaml: specYaml('notes-sim.yaml').replace('hours: 4', 'hours: 9'),
    });
    const latest = await t.developer.agent.call('post', envPath(), {
      projectId: project.id,
      name: 'ttl-latest',
      specId,
      ref,
    });
    const pinned = await t.developer.agent.call('post', envPath(), {
      projectId: project.id,
      name: 'ttl-pinned',
      specId,
      ref,
      specRevision: 1,
    });
    expect((latest.body as { ttlHours: number }).ttlHours).toBe(9);
    expect((pinned.body as { ttlHours: number }).ttlHours).toBe(4);
  });
});
