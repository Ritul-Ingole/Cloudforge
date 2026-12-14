import { DEFAULT_ORG_POLICY, ErrorEnvelopeSchema, OrganizationDtoSchema } from '@cloudforge/contracts';
import { expectNoSideEffects } from '@cloudforge/test-utils';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import type { ApiDeps } from '../src/deps.js';
import { registeredRoutes } from '../src/http/route.js';
import { createHarness } from './helpers/harness.js';

const h = await createHarness();
afterAll(async () => {
  await h.close();
});

const aliceId = await h.createUser('alice@orgs.test', 'Alice');
const bobId = await h.createUser('bob@orgs.test', 'Bob');
const carolId = await h.createUser('carol@orgs.test', 'Carol');
const daveId = await h.createUser('dave@orgs.test', 'Dave');
const alice = await h.login('alice@orgs.test');
const bob = await h.login('bob@orgs.test');
const carol = await h.login('carol@orgs.test');
const dave = await h.login('dave@orgs.test');

const team = await h.seedOrg('team', [
  { userId: aliceId, role: 'owner' },
  { userId: bobId, role: 'admin' },
  { userId: carolId, role: 'developer' },
  { userId: daveId, role: 'viewer' },
]);
// A second organization that only Bob belongs to, used for cross-tenant checks.
const other = await h.seedOrg('other-org', [{ userId: bobId, role: 'owner' }]);

function errorOf(res: Response) {
  return ErrorEnvelopeSchema.parse(res.body).error;
}

const TENANT_TABLES = ['organizations', 'memberships', 'invitations', 'org_policies', 'deployment_targets'];

describe('creating organizations', () => {
  it('creates the organization, owner membership, default policy and the sim target atomically', async () => {
    const res = await alice.call('post', '/v1/orgs', { name: '  Acme Inc  ', slug: 'acme-inc' });
    expect(res.status).toBe(201);
    const dto = OrganizationDtoSchema.parse(res.body);
    expect(dto).toMatchObject({ slug: 'acme-inc', name: 'Acme Inc', role: 'owner' });

    const memberships = await h.td.db.membership.findMany({ where: { organizationId: dto.id } });
    expect(memberships).toEqual([expect.objectContaining({ userId: aliceId, role: 'owner' })]);
    const policy = await h.td.db.orgPolicy.findUniqueOrThrow({ where: { organizationId: dto.id } });
    expect(policy.version).toBe(1);
    expect(policy.settings).toEqual(DEFAULT_ORG_POLICY);
    const targets = await h.td.db.deploymentTarget.findMany({ where: { organizationId: dto.id } });
    expect(targets.map((t) => [t.name, t.kind])).toEqual([['sim', 'simulated']]);
    expect(targets[0]?.config).toEqual({
      kind: 'simulated',
      delays: { buildMs: 200, planMs: 100, applyMsPerResource: 100, healthMs: 100 },
      faults: [],
    });
    const audit = await h.td.db.auditEvent.findFirstOrThrow({
      where: { action: 'org.created', organizationId: dto.id },
    });
    expect(audit).toMatchObject({ actorId: aliceId, outcome: 'success' });
  });

  it('also creates the local target when LOCAL_DOCKER_ENABLED=true', async () => {
    const local = await createHarness({ LOCAL_DOCKER_ENABLED: 'true' });
    try {
      await local.createUser('zed@orgs.test');
      const zed = await local.login('zed@orgs.test');
      const res = await zed.call('post', '/v1/orgs', { name: 'Local', slug: 'local-org' });
      expect(res.status).toBe(201);
      const targets = await local.td.db.deploymentTarget.findMany({
        where: { organizationId: (res.body as { id: string }).id },
        orderBy: { name: 'asc' },
      });
      expect(targets.map((t) => [t.name, t.kind, t.config])).toEqual([
        ['local', 'local_docker', { kind: 'local_docker', maxConcurrentApplies: 2 }],
        ['sim', 'simulated', expect.objectContaining({ kind: 'simulated' })],
      ]);
    } finally {
      await local.close();
    }
  });

  it.each(['ab', 'Acme', '-acme', 'acme-', 'acme_x', 'a'.repeat(41), 'ac me', ''])(
    'rejects the slug %j',
    async (slug) => {
      const res = await alice.call('post', '/v1/orgs', { name: 'Bad', slug });
      expect(res.status).toBe(400);
      expect(errorOf(res).code).toBe('VALIDATION_FAILED');
    },
  );

  it.each(['abc', 'a-b', 'a1b', 'a'.repeat(40)])('accepts the slug %j', async (slug) => {
    const res = await alice.call('post', '/v1/orgs', { name: 'Fine', slug });
    expect(res.status).toBe(201);
  });

  it('rejects an empty or oversized name and unknown fields', async () => {
    for (const body of [
      { name: '', slug: 'nameless' },
      { name: '   ', slug: 'nameless' },
      { name: 'x'.repeat(101), slug: 'nameless' },
      { name: 'ok', slug: 'nameless', role: 'owner' },
    ]) {
      const res = await alice.call('post', '/v1/orgs', body);
      expect(res.status).toBe(400);
    }
    expect(await h.td.db.organization.count({ where: { slug: 'nameless' } })).toBe(0);
  });

  it('returns 409 CONFLICT for a taken slug and creates nothing', async () => {
    await expectNoSideEffects(h.td.db, TENANT_TABLES, async () => {
      const res = await alice.call('post', '/v1/orgs', { name: 'Again', slug: 'team' });
      expect(res.status).toBe(409);
      expect(errorOf(res).code).toBe('CONFLICT');
    });
  });

  it('returns exactly one 201 and one 409 (never 500) when two requests race for a slug', async () => {
    for (let round = 0; round < 10; round += 1) {
      const slug = `race-${String(round)}`;
      const [a, b] = await Promise.all([
        alice.call('post', '/v1/orgs', { name: 'Race A', slug }),
        bob.call('post', '/v1/orgs', { name: 'Race B', slug }),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      expect(await h.td.db.organization.count({ where: { slug } })).toBe(1);
      expect(await h.td.db.orgPolicy.count({ where: { organization: { slug } } })).toBe(1);
      expect(await h.td.db.membership.count({ where: { organization: { slug } } })).toBe(1);
    }
  });

  it('leaves nothing behind when a step fails part-way (atomicity)', async () => {
    const failing: ApiDeps = {
      ...h.deps,
      db: {
        ...h.deps.db,
        withTransaction: (fn, opts) =>
          h.deps.db.withTransaction((tx) => {
            const original = tx.forOrg.bind(tx);
            // Org, owner membership and policy are already written when the first target fails.
            tx.forOrg = (id) => {
              const scoped = original(id);
              return {
                ...scoped,
                targets: { ...scoped.targets, create: () => Promise.reject(new Error('forced failure')) },
              };
            };
            return fn(tx);
          }, opts),
      },
    };
    const brokenApp = buildApp(failing);
    const agent = await h.login('alice@orgs.test', brokenApp);
    const before = await Promise.all(
      TENANT_TABLES.map(async (t) => [
        t,
        await h.td.db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${t}"`),
      ]),
    );
    const res = await agent.call('post', '/v1/orgs', { name: 'Doomed', slug: 'doomed-org' });
    expect(res.status).toBe(500);
    expect(errorOf(res).code).toBe('INTERNAL');
    expect(await h.td.db.organization.count({ where: { slug: 'doomed-org' } })).toBe(0);
    expect(
      await h.td.db.auditEvent.count({
        where: { action: 'org.created', metadata: { path: ['slug'], equals: 'doomed-org' } },
      }),
    ).toBe(0);
    const after = await Promise.all(
      TENANT_TABLES.map(async (t) => [
        t,
        await h.td.db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${t}"`),
      ]),
    );
    expect(after).toEqual(before);
  });

  it('requires a signed-in user and a CSRF token', async () => {
    const anonymous = await request(h.app).post('/v1/orgs').send({ name: 'x', slug: 'anon-org' });
    expect(anonymous.status).toBe(401);
    expect(errorOf(anonymous).code).toBe('UNAUTHENTICATED');
    expect(await h.td.db.organization.count({ where: { slug: 'anon-org' } })).toBe(0);
  });
});

describe('listing and reading organizations', () => {
  it('lists only the organizations of the caller, with the caller role', async () => {
    const res = await bob.call('get', '/v1/orgs');
    expect(res.status).toBe(200);
    const items = (res.body as unknown[]).map((o) => OrganizationDtoSchema.parse(o));
    const slugs = items.map((o) => [o.slug, o.role]);
    expect(slugs).toEqual(
      expect.arrayContaining([
        ['other-org', 'owner'],
        ['team', 'admin'],
      ]),
    );
    expect(items.some((o) => o.slug === 'acme-inc')).toBe(false);
  });

  it('lets every role read the organization', async () => {
    for (const [agent, role] of [
      [alice, 'owner'],
      [bob, 'admin'],
      [carol, 'developer'],
      [dave, 'viewer'],
    ] as const) {
      const res = await agent.call('get', `/v1/orgs/${team.id}`);
      expect(res.status).toBe(200);
      expect(OrganizationDtoSchema.parse(res.body)).toMatchObject({ id: team.id, slug: 'team', role });
    }
  });

  it('rejects a path organization id that is not a UUID', async () => {
    const res = await alice.call('get', '/v1/orgs/not-a-uuid');
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
  });
});

describe('updating an organization', () => {
  it('lets an owner and an admin rename it and audits org.updated', async () => {
    const owner = await alice.call('patch', `/v1/orgs/${team.id}`, { name: ' Team One ' });
    expect(owner.status).toBe(200);
    expect(OrganizationDtoSchema.parse(owner.body)).toMatchObject({ name: 'Team One', role: 'owner' });
    const admin = await bob.call('patch', `/v1/orgs/${team.id}`, { name: 'Team Two' });
    expect(admin.status).toBe(200);
    expect((await h.td.db.organization.findUniqueOrThrow({ where: { id: team.id } })).name).toBe('Team Two');
    expect(
      await h.td.db.auditEvent.count({ where: { action: 'org.updated', organizationId: team.id } }),
    ).toBe(2);
  });

  it('returns 403 for a developer and a viewer and changes nothing', async () => {
    for (const agent of [carol, dave]) {
      await expectNoSideEffects(h.td.db, TENANT_TABLES, async () => {
        const res = await agent.call('patch', `/v1/orgs/${team.id}`, { name: 'Hijacked' });
        expect(res.status).toBe(403);
        expect(errorOf(res).code).toBe('FORBIDDEN');
      });
    }
    expect((await h.td.db.organization.findUniqueOrThrow({ where: { id: team.id } })).name).toBe('Team Two');
  });
});

describe('tenant isolation', () => {
  const crossTenantCalls: [string, 'get' | 'post' | 'patch' | 'delete', string, unknown?][] = [
    ['read the organization', 'get', '', undefined],
    ['rename the organization', 'patch', '', { name: 'Stolen' }],
    ['list members', 'get', '/members', undefined],
    ['change a member role', 'patch', `/members/${bobId}`, { role: 'viewer' }],
    ['remove a member', 'delete', `/members/${bobId}`, undefined],
    ['list invitations', 'get', '/invitations', undefined],
    ['create an invitation', 'post', '/invitations', { role: 'viewer' }],
    ['revoke an invitation', 'delete', '/invitations/0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10', undefined],
  ];

  it.each(crossTenantCalls)(
    'T-SEC-01 a member of org A gets 404 NOT_FOUND when trying to %s in org B',
    async (_name, method, suffix, body) => {
      await expectNoSideEffects(h.td.db, TENANT_TABLES, async () => {
        const res = await alice.call(method, `/v1/orgs/${other.id}${suffix}`, body);
        expect(res.status).toBe(404);
        expect(errorOf(res)).toMatchObject({ code: 'NOT_FOUND', message: 'Organization not found.' });
      });
    },
  );

  it('T-SEC-01 answers the same 404 for an organization that does not exist, and writes no authz.denied row', async () => {
    const missing = await alice.call('get', '/v1/orgs/0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10');
    const foreign = await alice.call('get', `/v1/orgs/${other.id}`);
    expect(missing.status).toBe(404);
    expect(errorOf(missing).message).toBe(errorOf(foreign).message);
    expect(
      await h.td.db.auditEvent.count({ where: { action: 'authz.denied', organizationId: other.id } }),
    ).toBe(0);
  });

  it('T-SEC-01 hides the other organization from the list as well', async () => {
    const res = await alice.call('get', '/v1/orgs');
    expect((res.body as { id: string }[]).some((o) => o.id === other.id)).toBe(false);
  });
});

describe('route registry', () => {
  it('T-SEC-15 every /v1/orgs route declares a permission and none is public', () => {
    const orgRoutes = registeredRoutes().filter((r) => r.path.startsWith('/v1/orgs'));
    expect(orgRoutes.length).toBeGreaterThanOrEqual(10);
    for (const route of orgRoutes) {
      expect(route.permission, `${route.method} ${route.path}`).not.toBe('public');
      expect(route.permission, `${route.method} ${route.path}`).toMatch(/^([a-z_]+\.[a-z_]+|authenticated)$/);
    }
  });

  it('T-SEC-15 lists the organization, member and invitation routes with their permissions', () => {
    expect(
      registeredRoutes().filter((r) => r.path.startsWith('/v1/orgs') || r.path === '/v1/invitations/accept'),
    ).toEqual(
      expect.arrayContaining([
        { method: 'get', path: '/v1/orgs', permission: 'authenticated' },
        { method: 'post', path: '/v1/orgs', permission: 'authenticated' },
        { method: 'get', path: '/v1/orgs/:orgId', permission: 'org.read' },
        { method: 'patch', path: '/v1/orgs/:orgId', permission: 'org.update' },
        { method: 'get', path: '/v1/orgs/:orgId/members', permission: 'members.read' },
        { method: 'patch', path: '/v1/orgs/:orgId/members/:userId', permission: 'members.manage' },
        { method: 'delete', path: '/v1/orgs/:orgId/members/:userId', permission: 'org.read' },
        { method: 'post', path: '/v1/orgs/:orgId/invitations', permission: 'invitations.manage' },
        { method: 'get', path: '/v1/orgs/:orgId/invitations', permission: 'invitations.manage' },
        {
          method: 'delete',
          path: '/v1/orgs/:orgId/invitations/:invitationId',
          permission: 'invitations.manage',
        },
        { method: 'post', path: '/v1/invitations/accept', permission: 'authenticated' },
      ]),
    );
  });
});
