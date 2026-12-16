import { ErrorEnvelopeSchema, TargetDtoSchema } from '@cloudforge/contracts';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';
import { setupOrg } from './helpers/people.js';

const h = await createHarness({ SIMULATOR_FAULTS_ENABLED: 'false' });
const hFaults = await createHarness({ SIMULATOR_FAULTS_ENABLED: 'true' });
afterAll(async () => {
  await h.close();
  await hFaults.close();
});
const t = await setupOrg(h, 'targets');
const tf = await setupOrg(hFaults, 'faults');
const url = `/v1/orgs/${t.org.id}/targets`;

const errorOf = (res: Response) => ErrorEnvelopeSchema.parse(res.body).error;
const dtoOf = (res: Response) => TargetDtoSchema.parse(res.body);

const awsConfig = (over: Record<string, unknown> = {}) => ({
  kind: 'aws',
  accountId: '123456789012',
  region: 'ap-south-1',
  allowedRegions: ['ap-south-1'],
  provisionerRoleArn: 'arn:aws:iam::123456789012:role/cf-provisioner',
  executionRoleArn: 'arn:aws:iam::123456789012:role/cf-execution',
  codebuildProjectName: 'cf-build',
  clusterArn: 'arn:aws:ecs:ap-south-1:123456789012:cluster/cf',
  vpcId: 'vpc-0123456789abcdef0',
  subnetIds: ['subnet-0123456789abcdef0', 'subnet-0fedcba9876543210'],
  ecrRepositoryUri: '123456789012.dkr.ecr.ap-south-1.amazonaws.com/cf',
  stateBucket: 'cf-state-bucket',
  artifactsBucket: 'cf-artifacts-bucket',
  ssmPrefix: '/cloudforge',
  ingressCidrs: ['203.0.113.7/32'],
  allowPublicInternet: false,
  logRetentionDays: 3,
  maxConcurrentApplies: 1,
  ...over,
});
const simConfig = (faults: unknown[] = []) => ({ kind: 'simulated', faults });

let counter = 0;
const nextName = (prefix: string) => `${prefix}-${String((counter += 1))}`;

function create(
  who: { agent: { call: typeof t.owner.agent.call } },
  kind: string,
  config: unknown,
  name = nextName(kind === 'aws' ? 'aws' : 'sim'),
  base = url,
) {
  return who.agent.call('post', base, { name, kind, config });
}

function patch(
  who: { agent: { call: typeof t.owner.agent.call } },
  id: string,
  etag: string | null,
  body: unknown,
) {
  const req = who.agent.call('patch', `${url}/${id}`, body);
  return etag === null ? req : req.set('If-Match', etag);
}

describe('create target', () => {
  it('lets an admin create a simulated target with defaults, ETag "1" and availability', async () => {
    const res = await create(t.admin, 'simulated', { kind: 'simulated' });
    expect(res.status).toBe(201);
    expect(res.headers['etag']).toBe('"1"');
    const dto = dtoOf(res);
    expect(dto.configVersion).toBe(1);
    expect(dto.liveEnabled).toBe(false);
    expect(dto.config).toMatchObject({ kind: 'simulated', delays: { buildMs: 200 }, faults: [] });
    expect(dto.availability).toEqual({ status: 'available', reason: null });
  });

  it('reports local_docker as unavailable when LOCAL_DOCKER_ENABLED is off', async () => {
    const res = await create(t.admin, 'local_docker', { kind: 'local_docker' }, 'dock');
    expect(res.status).toBe(201);
    expect(dtoOf(res).availability).toEqual({
      status: 'unavailable',
      reason: 'local Docker disabled in this deployment',
    });
  });

  it('rejects a name outside the pattern and a config of another kind with 400', async () => {
    expect((await create(t.admin, 'simulated', simConfig(), 'Bad_Name')).status).toBe(400);
    expect((await create(t.admin, 'local_docker', simConfig())).status).toBe(400);
  });

  it('returns 409 CONFLICT for a duplicate name', async () => {
    await create(t.admin, 'simulated', simConfig(), 'dup-name').expect(201);
    const res = await create(t.admin, 'simulated', simConfig(), 'dup-name');
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('CONFLICT');
  });

  it('returns 403 for developer and viewer, 403 SCOPE_INSUFFICIENT for an API key, 404 for a stranger', async () => {
    for (const who of [t.developer, t.viewer])
      expect((await create(who, 'simulated', simConfig())).status).toBe(403);
    const key = await t.apiKeySecret();
    const res = await request(h.app)
      .post(url)
      .set('Authorization', `Bearer ${key}`)
      .send({ name: nextName('key'), kind: 'simulated', config: simConfig() });
    expect(res.status).toBe(403);
    expect(errorOf(res).code).toBe('SCOPE_INSUFFICIENT');
    expect((await create(t.stranger, 'simulated', simConfig())).status).toBe(404);
  });

  it('keeps the target absent after a denied create', async () => {
    await create(t.developer, 'simulated', simConfig(), 'denied-one').expect(403);
    const list = await t.owner.agent.call('get', url);
    expect((list.body as { name: string }[]).map((x) => x.name)).not.toContain('denied-one');
  });
});

describe('aws targets', () => {
  it('returns 403 when an admin creates an aws target and 201 for an owner', async () => {
    expect((await create(t.admin, 'aws', awsConfig())).status).toBe(403);
    const res = await create(t.owner, 'aws', awsConfig());
    expect(res.status).toBe(201);
    expect(dtoOf(res).availability).toEqual({ status: 'unavailable', reason: 'live AWS not enabled' });
  });

  it('rejects 0.0.0.0/0 unless allowPublicInternet is true', async () => {
    const open = awsConfig({ ingressCidrs: ['0.0.0.0/0'] });
    const res = await create(t.owner, 'aws', open);
    expect(res.status).toBe(400);
    expect(errorOf(res).details?.some((d) => d.path === '/config/ingressCidrs')).toBe(true);
    const allowed = await create(t.owner, 'aws', { ...open, allowPublicInternet: true });
    expect(allowed.status).toBe(201);
  });

  it('rejects an aws config with a region outside the deployment allowlist', async () => {
    const res = await create(t.owner, 'aws', awsConfig({ allowedRegions: ['us-east-1'] }));
    expect(res.status).toBe(400);
  });

  it('rejects a body with an unknown config field', async () => {
    expect((await create(t.owner, 'aws', awsConfig({ dockerHost: 'tcp://x:1' }))).status).toBe(400);
  });

  it('blocks an admin from changing any field of an existing aws target, and an owner can', async () => {
    const created = dtoOf(await create(t.owner, 'aws', awsConfig()));
    const etag = '"1"';
    for (const body of [
      { enabled: false },
      { config: awsConfig({ logRetentionDays: 5 }) },
      { liveEnabled: true },
    ]) {
      expect((await patch(t.admin, created.id, etag, body)).status, JSON.stringify(Object.keys(body))).toBe(
        403,
      );
    }
    const unchanged = dtoOf(await t.owner.agent.call('get', `${url}/${created.id}`));
    expect(unchanged).toMatchObject({ enabled: true, liveEnabled: false, configVersion: 1 });
    const res = await patch(t.owner, created.id, etag, { enabled: false });
    expect(res.status).toBe(200);
    expect(dtoOf(res).enabled).toBe(false);
  });
});

describe('update target', () => {
  async function fresh() {
    return dtoOf(await create(t.admin, 'simulated', simConfig()));
  }

  it('T-API-07 returns 400 if_match_required when If-Match is missing', async () => {
    const target = await fresh();
    const res = await patch(t.admin, target.id, null, { enabled: false });
    expect(res.status).toBe(400);
    expect(errorOf(res).details?.[0]?.code).toBe('if_match_required');
  });

  it('T-API-07 returns 409 VERSION_CONFLICT when the ETag is stale', async () => {
    const target = await fresh();
    await patch(t.admin, target.id, '"1"', { config: simConfig() }).expect(200);
    const res = await patch(t.admin, target.id, '"1"', { config: simConfig() });
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('VERSION_CONFLICT');
  });

  it('bumps configVersion and the ETag when config changes, not when only enabled changes', async () => {
    const target = await fresh();
    const first = await patch(t.admin, target.id, '"1"', {
      config: { kind: 'simulated', delays: { buildMs: 5 } },
    });
    expect(first.status).toBe(200);
    expect(first.headers['etag']).toBe('"2"');
    expect(dtoOf(first).configVersion).toBe(2);
    expect(dtoOf(first).config).toMatchObject({ delays: { buildMs: 5, planMs: 100 } });
    const second = await patch(t.admin, target.id, '"2"', { enabled: false });
    expect(second.status).toBe(200);
    expect(second.headers['etag']).toBe('"2"');
    const read = await t.viewer.agent.call('get', `${url}/${target.id}`);
    expect(read.headers['etag']).toBe('"2"');
  });

  it('lets exactly one of two concurrent config updates with the same ETag win', async () => {
    const target = await fresh();
    const [a, b] = await Promise.all([
      patch(t.owner, target.id, '"1"', { config: { kind: 'simulated', delays: { buildMs: 1 } } }),
      patch(t.admin, target.id, '"1"', { config: { kind: 'simulated', delays: { buildMs: 2 } } }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
  });

  it('rejects kind in the body (strict schema) and a config of another kind with 400', async () => {
    const target = await fresh();
    const withKind = await patch(t.admin, target.id, '"1"', { kind: 'local_docker' });
    expect(withKind.status).toBe(400);
    expect(errorOf(withKind).details?.[0]?.code).toBe('unknown_field');
    const other = await patch(t.admin, target.id, '"1"', { config: { kind: 'local_docker' } });
    expect(other.status).toBe(400);
    expect(dtoOf(await t.admin.agent.call('get', `${url}/${target.id}`)).kind).toBe('simulated');
  });

  it('rejects an empty patch with 400', async () => {
    const target = await fresh();
    expect((await patch(t.admin, target.id, '"1"', {})).status).toBe(400);
  });

  it('returns 403 for developer, viewer and API key, 404 for a stranger and an unknown id', async () => {
    const target = await fresh();
    for (const who of [t.developer, t.viewer]) {
      expect((await patch(who, target.id, '"1"', { enabled: false })).status).toBe(403);
    }
    const key = await t.apiKeySecret();
    const viaKey = await request(h.app)
      .patch(`${url}/${target.id}`)
      .set('Authorization', `Bearer ${key}`)
      .set('If-Match', '"1"')
      .send({ enabled: false });
    expect(viaKey.status).toBe(403);
    expect((await patch(t.stranger, target.id, '"1"', { enabled: false })).status).toBe(404);
    const unknown = await patch(t.admin, '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10', '"1"', { enabled: false });
    expect(unknown.status).toBe(404);
  });

  it('does not show a target of another organization', async () => {
    const other = dtoOf(
      await create(t.stranger, 'simulated', simConfig(), 'theirs', `/v1/orgs/${t.otherOrg.id}/targets`),
    );
    expect((await t.owner.agent.call('get', `${url}/${other.id}`)).status).toBe(404);
    expect((await patch(t.owner, other.id, '"1"', { enabled: false })).status).toBe(404);
    const list = await t.owner.agent.call('get', url);
    expect((list.body as { name: string }[]).map((x) => x.name)).not.toContain('theirs');
  });
});

describe('liveEnabled', () => {
  it('lets only an owner change it, in both directions, and audits from/to only', async () => {
    const aws = dtoOf(await create(t.owner, 'aws', awsConfig()));
    expect((await patch(t.admin, aws.id, '"1"', { liveEnabled: true })).status).toBe(403);
    const on = await patch(t.owner, aws.id, '"1"', { liveEnabled: true });
    expect(on.status).toBe(200);
    expect(dtoOf(on).liveEnabled).toBe(true);
    expect((await patch(t.admin, aws.id, '"1"', { liveEnabled: false })).status).toBe(403);
    expect(dtoOf(await t.owner.agent.call('get', `${url}/${aws.id}`)).liveEnabled).toBe(true);
    await patch(t.owner, aws.id, '"1"', { liveEnabled: false }).expect(200);
    const rows = await t.audit('target.live_enabled_changed');
    expect(rows.slice(-2).map((r) => r.metadata)).toEqual([
      { from: false, to: true },
      { from: true, to: false },
    ]);
  });

  it('is only a database flag: availability stays unavailable while the account is not allowed', async () => {
    const aws = dtoOf(await create(t.owner, 'aws', awsConfig()));
    const res = await patch(t.owner, aws.id, '"1"', { liveEnabled: true });
    expect(dtoOf(res).availability).toEqual({ status: 'unavailable', reason: 'live AWS not enabled' });
  });

  it('returns 403 for an admin and 422 TARGET_NOT_ENABLED for an owner on a non-aws target', async () => {
    const sim = dtoOf(await create(t.admin, 'simulated', simConfig()));
    for (const value of [true, false]) {
      expect((await patch(t.admin, sim.id, '"1"', { liveEnabled: value })).status).toBe(403);
    }
    const res = await patch(t.owner, sim.id, '"1"', { liveEnabled: true });
    expect(res.status).toBe(422);
    expect(errorOf(res).code).toBe('TARGET_NOT_ENABLED');
    expect(dtoOf(await t.owner.agent.call('get', `${url}/${sim.id}`)).liveEnabled).toBe(false);
  });
});

describe('simulator faults', () => {
  const fault = [{ point: 'apply', mode: 'fail', times: 1 }];

  it('rejects a non-empty faults array when SIMULATOR_FAULTS_ENABLED is false', async () => {
    const res = await create(t.admin, 'simulated', simConfig(fault));
    expect(res.status).toBe(400);
    expect(errorOf(res).details?.[0]?.code).toBe('faults_disabled');
    const target = dtoOf(await create(t.admin, 'simulated', simConfig()));
    expect((await patch(t.admin, target.id, '"1"', { config: simConfig(fault) })).status).toBe(400);
  });

  it('accepts faults when SIMULATOR_FAULTS_ENABLED is true', async () => {
    const res = await create(
      tf.admin,
      'simulated',
      simConfig(fault),
      'faulty',
      `/v1/orgs/${tf.org.id}/targets`,
    );
    expect(res.status).toBe(201);
    expect(dtoOf(res).config).toMatchObject({ faults: fault });
  });
});

describe('audit and reads', () => {
  it('records target.created and target.updated without config contents', async () => {
    const target = dtoOf(await create(t.admin, 'simulated', simConfig(), 'audited'));
    await patch(t.admin, target.id, '"1"', { config: { kind: 'simulated', delays: { buildMs: 9 } } }).expect(
      200,
    );
    const created = (await t.audit('target.created')).map((r) => r.metadata);
    expect(created).toContainEqual({ name: 'audited', kind: 'simulated' });
    const updated = (await t.audit('target.updated')).at(-1)?.metadata;
    expect(updated).toEqual({ name: 'audited', changed: ['config'], configVersion: 2 });
  });

  it('lets a viewer list targets', async () => {
    const res = await t.viewer.agent.call('get', url);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
  });
});
