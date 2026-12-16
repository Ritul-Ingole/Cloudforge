import { ErrorEnvelopeSchema } from '@cloudforge/contracts';
import { AppError, canonicalJson, sha256Hex } from '@cloudforge/core';
import { NIL_ORG_ID } from '@cloudforge/db';
import { z } from 'zod';
import request from 'supertest';
import type { Response, Test } from 'supertest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { ApiDeps } from '../src/deps.js';
import { route } from '../src/http/route.js';
import { createHarness } from './helpers/harness.js';
import type { Agent } from './helpers/harness.js';

// ---- test-only routes: every one is idempotent and needs only a signed-in principal ----
const counters = { executions: 0, flakyAttempts: 0 };
let releaseSlow: () => void = () => undefined;
let slowStarted: () => void = () => undefined;

const testRoutes = [
  route({
    method: 'post',
    path: '/v1/test/counter',
    permission: 'authenticated',
    idempotent: true,
    body: z.strictObject({ n: z.number().optional() }),
    handler: (_req, res) => {
      counters.executions += 1;
      res.setHeader('Location', `/v1/test/counter/${String(counters.executions)}`);
      res.setHeader('ETag', `"v${String(counters.executions)}"`);
      res.setHeader('X-Not-Stored', 'x');
      res.status(201).json({ count: counters.executions });
      return Promise.resolve();
    },
  }),
  route({
    method: 'post',
    path: '/v1/test/flaky',
    permission: 'authenticated',
    idempotent: true,
    handler: (_req, res) => {
      counters.flakyAttempts += 1;
      if (counters.flakyAttempts === 1) return Promise.reject(new Error('first attempt fails'));
      res.status(200).json({ attempts: counters.flakyAttempts });
      return Promise.resolve();
    },
  }),
  route({
    method: 'post',
    path: '/v1/test/slow',
    permission: 'authenticated',
    idempotent: true,
    handler: async (_req, res) => {
      slowStarted();
      await new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      res.status(201).json({ slow: true });
    },
  }),
  route({
    method: 'post',
    path: '/v1/test/conflict',
    permission: 'authenticated',
    idempotent: true,
    handler: () => {
      counters.executions += 1;
      return Promise.reject(new AppError('CONFLICT', 'The name is taken.'));
    },
  }),
  route({
    method: 'post',
    path: '/v1/test/empty',
    permission: 'authenticated',
    idempotent: true,
    handler: (_req, res) => {
      counters.executions += 1;
      res.status(204).end();
      return Promise.resolve();
    },
  }),
  route({
    method: 'post',
    path: '/v1/test/secret',
    permission: 'authenticated',
    idempotent: true,
    shownOnce: ['secret', 'nested.token'],
    handler: (_req, res) => {
      res.status(201).json({ secret: 'S3CR3T-VALUE', nested: { token: 'T0K3N-VALUE', keep: 'visible' } });
      return Promise.resolve();
    },
  }),
];

const h = await createHarness({}, { extraRoutes: testRoutes });
afterAll(async () => {
  await h.close();
});

const START = h.clock.now();
afterEach(() => {
  h.clock.set(START);
});

type Person = { id: string; agent: Agent };
async function person(name: string): Promise<Person> {
  const email = `${name}@idem.test`;
  const id = await h.createUser(email, name);
  return { id, agent: await h.login(email) };
}

const owner = await person('owner');
const admin = await person('admin');
const viewer = await person('viewer');
const org = await h.seedOrg('idem-org', [
  { userId: owner.id, role: 'owner' },
  { userId: admin.id, role: 'admin' },
  { userId: viewer.id, role: 'viewer' },
]);
const otherOrg = await h.seedOrg('idem-org-2', [{ userId: owner.id, role: 'owner' }]);

let keyCounter = 0;
const newKey = (): string => `key-${String(Date.now())}-${String((keyCounter += 1))}`;

function withKey(test: Test, key: string): Test {
  return test.set('Idempotency-Key', key);
}
const asAgent = (who: Person, path: string, key: string, body?: unknown) =>
  withKey(who.agent.call('post', path, body ?? {}), key);

function errorOf(res: Response) {
  return ErrorEnvelopeSchema.parse(res.body).error;
}

describe('T-API-04 replay', () => {
  it('T-API-04 replays the stored response with Idempotent-Replayed and does not run the handler again', async () => {
    const key = newKey();
    const body = { name: 'Replay Org', slug: 'replay-org' };
    const first = await asAgent(owner, '/v1/orgs', key, body);
    expect(first.status).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    const audits = await h.td.db.auditEvent.count({ where: { action: 'org.created' } });

    const second = await asAgent(owner, '/v1/orgs', key, body);
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
    expect(await h.td.db.organization.count({ where: { slug: 'replay-org' } })).toBe(1);
    expect(await h.td.db.auditEvent.count({ where: { action: 'org.created' } })).toBe(audits);
  });

  it('T-API-04 scopes POST /v1/orgs to the nil organization and keeps the record for 24 hours', async () => {
    const key = newKey();
    await asAgent(owner, '/v1/orgs', key, { name: 'Scoped', slug: 'scoped-org' });
    const record = await h.td.db.idempotencyRecord.findFirstOrThrow({ where: { key } });
    expect(record).toMatchObject({
      organizationId: NIL_ORG_ID,
      principalKey: `user:${owner.id}`,
      method: 'POST',
      path: '/v1/orgs',
      status: 'completed',
      responseStatus: 201,
    });
    expect(record.fingerprint).toBe(
      sha256Hex(`POST /v1/orgs\n${canonicalJson({ name: 'Scoped', slug: 'scoped-org' })}`),
    );
    expect(record.expiresAt.getTime() - h.clock.now().getTime()).toBe(86_400_000);
  });

  it('T-API-04 treats a body that differs only in key order as the same request', async () => {
    const key = newKey();
    const first = await asAgent(owner, '/v1/orgs', key, { name: 'Order', slug: 'order-org' });
    const second = await asAgent(owner, '/v1/orgs', key, { slug: 'order-org', name: 'Order' });
    expect(first.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual(first.body);
  });

  it('T-API-04 keeps Location and ETag from the stored allowlist and nothing else, and replays 204', async () => {
    const key = newKey();
    const first = await asAgent(owner, '/v1/test/counter', key);
    const second = await asAgent(owner, '/v1/test/counter', key);
    expect(second.status).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.headers['location']).toBe(first.headers['location']);
    expect(second.headers['etag']).toBe(first.headers['etag']);
    expect(second.headers['x-not-stored']).toBeUndefined();
    expect(second.body).toEqual(first.body);

    const emptyKey = newKey();
    const before = counters.executions;
    const e1 = await asAgent(owner, '/v1/test/empty', emptyKey);
    const e2 = await asAgent(owner, '/v1/test/empty', emptyKey);
    expect([e1.status, e2.status]).toEqual([204, 204]);
    expect(e2.headers['idempotent-replayed']).toBe('true');
    expect(counters.executions).toBe(before + 1);
  });

  it('T-API-04 stores and replays a 4xx result, with the error requestId of the replay', async () => {
    const key = newKey();
    const first = await asAgent(owner, '/v1/test/conflict', key);
    const second = await asAgent(owner, '/v1/test/conflict', key);
    expect([first.status, second.status]).toEqual([409, 409]);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(errorOf(second)).toMatchObject({ code: 'CONFLICT', message: 'The name is taken.' });
    expect(errorOf(second).requestId).toBe(second.headers['x-request-id']);
    expect(errorOf(second).requestId).not.toBe(errorOf(first).requestId);
    const stored = await h.td.db.idempotencyRecord.findFirstOrThrow({ where: { key } });
    expect(stored.responseStatus).toBe(409);
  });

  it('T-API-04 runs the request normally when no Idempotency-Key is sent', async () => {
    const before = counters.executions;
    await owner.agent.call('post', '/v1/test/counter', {});
    await owner.agent.call('post', '/v1/test/counter', {});
    expect(counters.executions).toBe(before + 2);
  });

  it('T-API-04 rejects an invalid Idempotency-Key with 400 and stores nothing', async () => {
    for (const key of ['has space', 'a'.repeat(101), 'bad/key', 'ünï', '']) {
      const res = await owner.agent.call('post', '/v1/test/counter', {}).set('Idempotency-Key', key);
      expect(res.status, JSON.stringify(key)).toBe(400);
      expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    }
    expect(await h.td.db.idempotencyRecord.count({ where: { key: 'has space' } })).toBe(0);
  });

  it('T-API-04 does not store a request that failed validation, so the key can be used afterwards', async () => {
    const key = newKey();
    const bad = await asAgent(owner, '/v1/orgs', key, { name: 'x', slug: 'Bad Slug' });
    expect(bad.status).toBe(400);
    expect(await h.td.db.idempotencyRecord.count({ where: { key } })).toBe(0);
    const good = await asAgent(owner, '/v1/orgs', key, { name: 'Fine', slug: 'fine-after-bad' });
    expect(good.status).toBe(201);
    expect(good.headers['idempotent-replayed']).toBeUndefined();
  });

  it('T-API-04 gives each user, and each organization, its own scope for the same key', async () => {
    const key = newKey();
    const byOwner = await asAgent(owner, '/v1/orgs', key, { name: 'Shared', slug: 'shared-key-a' });
    const byAdmin = await asAgent(admin, '/v1/orgs', key, { name: 'Shared', slug: 'shared-key-b' });
    expect([byOwner.status, byAdmin.status]).toEqual([201, 201]);
    expect(byAdmin.headers['idempotent-replayed']).toBeUndefined();

    const invKey = newKey();
    const inOrg = await asAgent(owner, `/v1/orgs/${org.id}/invitations`, invKey, { role: 'viewer' });
    const inOther = await asAgent(owner, `/v1/orgs/${otherOrg.id}/invitations`, invKey, { role: 'viewer' });
    expect([inOrg.status, inOther.status]).toEqual([201, 201]);
    expect(inOther.headers['idempotent-replayed']).toBeUndefined();
  });
});

describe('T-API-04 reuse and in-progress', () => {
  it('T-API-04 answers 422 IDEMPOTENCY_KEY_REUSED for the same key with another body', async () => {
    const key = newKey();
    await asAgent(owner, '/v1/orgs', key, { name: 'First', slug: 'reuse-first' });
    const res = await asAgent(owner, '/v1/orgs', key, { name: 'Second', slug: 'reuse-second' });
    expect(res.status).toBe(422);
    expect(errorOf(res).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await h.td.db.organization.count({ where: { slug: 'reuse-second' } })).toBe(0);
  });

  it('T-API-04 answers 422 for the same key on another path in the same scope', async () => {
    const key = newKey();
    const invite = await asAgent(owner, `/v1/orgs/${org.id}/invitations`, key, { role: 'viewer' });
    expect(invite.status).toBe(201);
    const apiKey = await asAgent(owner, `/v1/orgs/${org.id}/api-keys`, key, { name: 'k', scopes: ['read'] });
    expect(apiKey.status).toBe(422);
    expect(errorOf(apiKey).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await h.td.db.apiKey.count({ where: { name: 'k', organizationId: org.id } })).toBe(0);
  });

  it('T-API-04 answers 409 IDEMPOTENCY_IN_PROGRESS with Retry-After while the first request runs, then replays', async () => {
    const key = newKey();
    const started = new Promise<void>((resolve) => {
      slowStarted = resolve;
    });
    const first = asAgent(owner, '/v1/test/slow', key).then((res) => res);
    await started;

    const duplicate = await asAgent(owner, '/v1/test/slow', key);
    expect(duplicate.status).toBe(409);
    expect(errorOf(duplicate).code).toBe('IDEMPOTENCY_IN_PROGRESS');
    expect(duplicate.headers['retry-after']).toBe('1');

    const different = await asAgent(owner, '/v1/test/slow', key, { n: 1 });
    expect(different.status).toBe(422);

    releaseSlow();
    const done = await first;
    expect(done.status).toBe(201);
    const replay = await asAgent(owner, '/v1/test/slow', key);
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
  });

  it('T-API-04 runs exactly one of two parallel identical requests (10 rounds)', async () => {
    const outcomes: string[] = [];
    for (let round = 0; round < 10; round += 1) {
      const key = newKey();
      const body = { name: `Parallel ${String(round)}`, slug: `parallel-${String(round)}` };
      const [a, b] = await Promise.all([
        asAgent(owner, '/v1/orgs', key, body),
        asAgent(owner, '/v1/orgs', key, body),
      ]);
      const executed = [a, b].filter(
        (r) => r.status === 201 && r.headers['idempotent-replayed'] === undefined,
      );
      expect(executed, `round ${String(round)}`).toHaveLength(1);
      const other = [a, b].find((r) => r !== executed[0]);
      expect([201, 409], `round ${String(round)}`).toContain(other?.status);
      if (other?.status === 409) expect(errorOf(other).code).toBe('IDEMPOTENCY_IN_PROGRESS');
      else expect(other?.headers['idempotent-replayed']).toBe('true');
      expect(await h.td.db.organization.count({ where: { slug: body.slug } })).toBe(1);
      expect(await h.td.db.idempotencyRecord.count({ where: { key } })).toBe(1);
      outcomes.push(other?.status === 409 ? '201+409' : '201+replay');
    }
    process.stdout.write(`parallel pairs: ${JSON.stringify(outcomes)}\n`);
  });

  it('T-API-04 ignores an expired record and runs the request again', async () => {
    const key = newKey();
    const body = { name: 'Expired', slug: 'expired-record' };
    await h.td.db.idempotencyRecord.create({
      data: {
        id: '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10',
        organizationId: NIL_ORG_ID,
        principalKey: `user:${owner.id}`,
        key,
        method: 'POST',
        path: '/v1/orgs',
        fingerprint: sha256Hex('something else'),
        status: 'completed',
        responseStatus: 201,
        responseBody: { headers: {}, body: { stale: true } },
        expiresAt: new Date(h.clock.now().getTime() - 1000),
      },
    });
    const res = await asAgent(owner, '/v1/orgs', key, body);
    expect(res.status).toBe(201);
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(res.body).not.toHaveProperty('stale');
    expect(await h.td.db.idempotencyRecord.count({ where: { key } })).toBe(1);
  });
});

describe('T-API-04 failures', () => {
  it('T-API-04 deletes the record after a 5xx so a retry runs, then replays the success', async () => {
    counters.flakyAttempts = 0;
    const key = newKey();
    const first = await asAgent(owner, '/v1/test/flaky', key);
    expect(first.status).toBe(500);
    expect(await h.td.db.idempotencyRecord.count({ where: { key } })).toBe(0);
    const retry = await asAgent(owner, '/v1/test/flaky', key);
    expect(retry.status).toBe(200);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
    expect(counters.flakyAttempts).toBe(2);
    const replay = await asAgent(owner, '/v1/test/flaky', key);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    expect(counters.flakyAttempts).toBe(2);
  });

  it('T-API-04 still sends the normal response, deletes the record and logs without secrets when storing fails', async () => {
    const real = h.deps.db;
    const failing: ApiDeps = {
      ...h.deps,
      db: {
        ...real,
        forOrg: (id) => {
          const scoped = real.forOrg(id);
          return {
            ...scoped,
            idempotency: {
              ...scoped.idempotency,
              complete: () => Promise.reject(new Error('boom SECRET-IN-ERROR')),
            },
          };
        },
      },
    };
    const app = buildApp(failing, { extraRoutes: testRoutes });
    const agent = await h.login('owner@idem.test', app);
    const key = newKey();
    const before = counters.executions;
    const res = await withKey(agent.call('post', '/v1/test/counter', {}), key);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ count: before + 1 });
    expect(await h.td.db.idempotencyRecord.count({ where: { key } })).toBe(0);
    const logs = h.logLines.join('\n');
    expect(logs).toContain('idempotency record could not be stored');
    expect(logs).not.toContain('SECRET-IN-ERROR');
    const again = await withKey(agent.call('post', '/v1/test/counter', {}), key);
    expect(again.status).toBe(201);
    expect(counters.executions).toBe(before + 2);
  });
});

describe('T-API-04 one-time secrets', () => {
  it('T-API-04 shows the API key secret only in the first response and never stores it', async () => {
    const key = newKey();
    const path = `/v1/orgs/${org.id}/api-keys`;
    const first = await asAgent(owner, path, key, { name: 'once', scopes: ['read'] });
    const second = await asAgent(owner, path, key, { name: 'once', scopes: ['read'] });
    const real = (first.body as { secret: string }).secret;
    expect(real).toMatch(/^cfk_[0-9A-HJKMNP-TV-Z]{12}_/);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toEqual({
      apiKey: (first.body as { apiKey: unknown }).apiKey,
      secret: '[shown-once]',
    });
    expect(await h.td.db.apiKey.count({ where: { name: 'once' } })).toBe(1);
    const dump = JSON.stringify(await h.td.db.idempotencyRecord.findMany());
    expect(dump).not.toContain(real);
    expect(dump).not.toContain(real.slice(17));
    expect(dump).toContain('[shown-once]');
  });

  it('T-API-04 shows the invitation token and accept URL only in the first response and never stores them', async () => {
    const key = newKey();
    const path = `/v1/orgs/${org.id}/invitations`;
    const first = await asAgent(owner, path, key, { role: 'viewer' });
    const second = await asAgent(owner, path, key, { role: 'viewer' });
    const { token, acceptUrl } = first.body as { token: string; acceptUrl: string };
    expect(acceptUrl).toContain(token);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body).toMatchObject({ token: '[shown-once]', acceptUrl: '[shown-once]' });
    expect((second.body as { invitation: unknown }).invitation).toEqual(
      (first.body as { invitation: unknown }).invitation,
    );
    const dump = JSON.stringify(await h.td.db.idempotencyRecord.findMany());
    expect(dump).not.toContain(token);
    expect(
      await h.td.db.invitation.count({
        where: { id: (first.body as { invitation: { id: string } }).invitation.id },
      }),
    ).toBe(1);
  });

  it('T-API-04 redacts nested paths and keeps the other fields', async () => {
    const key = newKey();
    const first = await asAgent(owner, '/v1/test/secret', key);
    const second = await asAgent(owner, '/v1/test/secret', key);
    expect(first.body).toEqual({ secret: 'S3CR3T-VALUE', nested: { token: 'T0K3N-VALUE', keep: 'visible' } });
    expect(second.body).toEqual({
      secret: '[shown-once]',
      nested: { token: '[shown-once]', keep: 'visible' },
    });
    const stored = JSON.stringify(
      (await h.td.db.idempotencyRecord.findFirstOrThrow({ where: { key } })).responseBody,
    );
    expect(stored).not.toContain('S3CR3T-VALUE');
    expect(stored).not.toContain('T0K3N-VALUE');
  });
});

describe('T-API-04 order of operations', () => {
  it('T-API-04 a revoked API key cannot replay a stored response', async () => {
    const created = await owner.agent.call('post', `/v1/orgs/${org.id}/api-keys`, {
      name: 'replayer',
      scopes: ['read'],
    });
    const secret = (created.body as { secret: string }).secret;
    const keyRowId = (created.body as { apiKey: { id: string } }).apiKey.id;
    const key = newKey();
    const send = () =>
      request(h.app)
        .post('/v1/test/counter')
        .set('Authorization', `Bearer ${secret}`)
        .set('Idempotency-Key', key)
        .send({});
    const first = await send();
    expect(first.status).toBe(201);
    expect((await send()).headers['idempotent-replayed']).toBe('true');

    await owner.agent.call('delete', `/v1/orgs/${org.id}/api-keys/${keyRowId}`);
    const after = await send();
    expect(after.status).toBe(401);
    expect(errorOf(after).code).toBe('API_KEY_REVOKED');
    expect(after.headers['idempotent-replayed']).toBeUndefined();
  });

  it('T-API-04 a member who lost the permission, or the membership, cannot replay', async () => {
    const user = await person('demoted');
    await h.deps.db.forOrg(org.id).memberships.create({ userId: user.id, role: 'admin' });
    const key = newKey();
    const path = `/v1/orgs/${org.id}/invitations`;
    const first = await asAgent(user, path, key, { role: 'viewer' });
    expect(first.status).toBe(201);
    expect((await asAgent(user, path, key, { role: 'viewer' })).headers['idempotent-replayed']).toBe('true');

    await h.deps.db.forOrg(org.id).memberships.updateRole(user.id, 'viewer');
    const demoted = await asAgent(user, path, key, { role: 'viewer' });
    expect(demoted.status).toBe(403);
    expect(errorOf(demoted).code).toBe('FORBIDDEN');
    expect(demoted.headers['idempotent-replayed']).toBeUndefined();

    await h.deps.db.forOrg(org.id).memberships.remove(user.id);
    const removed = await asAgent(user, path, key, { role: 'viewer' });
    expect(removed.status).toBe(404);
    expect(errorOf(removed).code).toBe('NOT_FOUND');
    expect(removed.headers['idempotent-replayed']).toBeUndefined();
  });

  it('T-API-04 a signed-out caller cannot replay either', async () => {
    const key = newKey();
    await asAgent(owner, '/v1/test/counter', key);
    const anonymous = await request(h.app).post('/v1/test/counter').set('Idempotency-Key', key).send({});
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers['idempotent-replayed']).toBeUndefined();
  });
});
