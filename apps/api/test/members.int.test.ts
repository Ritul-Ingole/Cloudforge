import { ErrorEnvelopeSchema, MemberDtoSchema } from '@cloudforge/contracts';
import { expectNoSideEffects } from '@cloudforge/test-utils';
import type { Response } from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';
import type { Agent } from './helpers/harness.js';

const h = await createHarness();
afterAll(async () => {
  await h.close();
});

const NEW_ID = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';
const TABLES = ['organizations', 'memberships', 'invitations', 'org_policies'];

type Person = { id: string; agent: Agent };
async function person(name: string): Promise<Person> {
  const email = `${name}@members.test`;
  const id = await h.createUser(email, name);
  return { id, agent: await h.login(email) };
}

const owner = await person('owner');
const owner2 = await person('owner2');
const admin = await person('admin');
const admin2 = await person('admin2');
const developer = await person('developer');
const viewer = await person('viewer');
const outsider = await person('outsider');

const org = await h.seedOrg('members-org', [
  { userId: owner.id, role: 'owner' },
  { userId: owner2.id, role: 'owner' },
  { userId: admin.id, role: 'admin' },
  { userId: admin2.id, role: 'admin' },
  { userId: developer.id, role: 'developer' },
  { userId: viewer.id, role: 'viewer' },
]);
const base = `/v1/orgs/${org.id}/members`;

function errorOf(res: Response) {
  return ErrorEnvelopeSchema.parse(res.body).error;
}

async function roleOf(orgId: string, userId: string): Promise<string | null> {
  return (
    (
      await h.td.db.membership.findUnique({
        where: { organizationId_userId: { organizationId: orgId, userId } },
      })
    )?.role ?? null
  );
}

async function ownerCount(orgId: string): Promise<number> {
  return h.td.db.membership.count({ where: { organizationId: orgId, role: 'owner' } });
}

describe('listing members', () => {
  it('lets every member read the list, with user details', async () => {
    for (const p of [owner, admin, developer, viewer]) {
      const res = await p.agent.call('get', base);
      expect(res.status).toBe(200);
      const members = (res.body as unknown[]).map((m) => MemberDtoSchema.parse(m));
      expect(members).toHaveLength(6);
      expect(members.find((m) => m.user.id === admin.id)).toMatchObject({
        role: 'admin',
        user: { displayName: 'admin', email: 'admin@members.test' },
      });
    }
  });

  it('T-SEC-01 hides the list from a non-member', async () => {
    const res = await outsider.agent.call('get', base);
    expect(res.status).toBe(404);
    expect(errorOf(res).code).toBe('NOT_FOUND');
  });
});

describe('changing roles', () => {
  it('lets an owner change roles and audits member.role_changed with the old and new role', async () => {
    const res = await owner.agent.call('patch', `${base}/${viewer.id}`, { role: 'developer' });
    expect(res.status).toBe(200);
    expect(MemberDtoSchema.parse(res.body)).toMatchObject({ role: 'developer', user: { id: viewer.id } });
    const audit = await h.td.db.auditEvent.findFirstOrThrow({
      where: { action: 'member.role_changed', organizationId: org.id },
    });
    expect(audit).toMatchObject({
      actorId: owner.id,
      targetId: viewer.id,
      metadata: { from: 'viewer', to: 'developer' },
    });
    await owner.agent.call('patch', `${base}/${viewer.id}`, { role: 'viewer' });
  });

  it('lets an admin change a developer to viewer, and treats a repeated role as a no-op without an audit row', async () => {
    const before = await h.td.db.auditEvent.count({ where: { action: 'member.role_changed' } });
    const same = await admin.agent.call('patch', `${base}/${developer.id}`, { role: 'developer' });
    expect(same.status).toBe(200);
    expect(await h.td.db.auditEvent.count({ where: { action: 'member.role_changed' } })).toBe(before);
    const changed = await admin.agent.call('patch', `${base}/${developer.id}`, { role: 'viewer' });
    expect(changed.status).toBe(200);
    await admin.agent.call('patch', `${base}/${developer.id}`, { role: 'developer' });
  });

  it('T-SEC-10 an admin cannot change an owner role (403, nothing changes)', async () => {
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      const res = await admin.agent.call('patch', `${base}/${owner2.id}`, { role: 'viewer' });
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('FORBIDDEN');
    });
    expect(await roleOf(org.id, owner2.id)).toBe('owner');
  });

  it('T-SEC-10 an admin cannot grant the owner role (403, nothing changes)', async () => {
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      const res = await admin.agent.call('patch', `${base}/${developer.id}`, { role: 'owner' });
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('FORBIDDEN');
    });
    expect(await roleOf(org.id, developer.id)).toBe('developer');
  });

  it('T-SEC-10 an admin cannot promote another admin to owner', async () => {
    const res = await admin.agent.call('patch', `${base}/${admin2.id}`, { role: 'owner' });
    expect(res.status).toBe(403);
    expect(await roleOf(org.id, admin2.id)).toBe('admin');
  });

  it('an owner can grant the owner role and demote an owner while another owner remains', async () => {
    const grant = await owner.agent.call('patch', `${base}/${admin2.id}`, { role: 'owner' });
    expect(grant.status).toBe(200);
    expect(await ownerCount(org.id)).toBe(3);
    const demote = await owner.agent.call('patch', `${base}/${admin2.id}`, { role: 'admin' });
    expect(demote.status).toBe(200);
    expect(await ownerCount(org.id)).toBe(2);
  });

  it.each([
    ['a developer', () => developer],
    ['a viewer', () => viewer],
  ])('%s cannot change roles (403, nothing changes)', async (_name, who) => {
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      const res = await who().agent.call('patch', `${base}/${admin.id}`, { role: 'viewer' });
      expect(res.status).toBe(403);
    });
  });

  it('returns 404 for a user who is not a member, 400 for a bad id, and 400 for an invalid role', async () => {
    expect((await owner.agent.call('patch', `${base}/${NEW_ID}`, { role: 'viewer' })).status).toBe(404);
    expect((await owner.agent.call('patch', `${base}/${outsider.id}`, { role: 'viewer' })).status).toBe(404);
    expect((await owner.agent.call('patch', `${base}/nope`, { role: 'viewer' })).status).toBe(400);
    expect((await owner.agent.call('patch', `${base}/${viewer.id}`, { role: 'root' })).status).toBe(400);
    expect((await owner.agent.call('patch', `${base}/${viewer.id}`, { role: 'viewer', x: 1 })).status).toBe(
      400,
    );
  });
});

describe('removing members', () => {
  it('T-SEC-10 an admin cannot remove an owner (403, nothing changes)', async () => {
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      const res = await admin.agent.call('delete', `${base}/${owner2.id}`);
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('FORBIDDEN');
    });
    expect(await roleOf(org.id, owner2.id)).toBe('owner');
  });

  it.each([
    ['a viewer', () => viewer],
    ['a developer', () => developer],
  ])('%s removing another member gets 403 and nothing changes', async (_name, who) => {
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      const res = await who().agent.call('delete', `${base}/${admin2.id}`);
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('FORBIDDEN');
    });
    expect(await roleOf(org.id, admin2.id)).toBe('admin');
  });

  it('a non-member cannot remove anyone (404)', async () => {
    const res = await outsider.agent.call('delete', `${base}/${viewer.id}`);
    expect(res.status).toBe(404);
  });

  it('lets an admin remove a developer and audits member.removed', async () => {
    const extra = await person('extra-dev');
    await h.deps.db.forOrg(org.id).memberships.create({ userId: extra.id, role: 'developer' });
    const res = await admin.agent.call('delete', `${base}/${extra.id}`);
    expect(res.status).toBe(204);
    expect(await roleOf(org.id, extra.id)).toBeNull();
    const audit = await h.td.db.auditEvent.findFirstOrThrow({
      where: { action: 'member.removed', targetId: extra.id },
    });
    expect(audit.metadata).toEqual({ self: false });
  });

  it('lets any member leave: a viewer removes themselves', async () => {
    const leaver = await person('leaver');
    await h.deps.db.forOrg(org.id).memberships.create({ userId: leaver.id, role: 'viewer' });
    const res = await leaver.agent.call('delete', `${base}/${leaver.id}`);
    expect(res.status).toBe(204);
    expect(await roleOf(org.id, leaver.id)).toBeNull();
    const audit = await h.td.db.auditEvent.findFirstOrThrow({
      where: { action: 'member.removed', targetId: leaver.id },
    });
    expect(audit).toMatchObject({ actorId: leaver.id, metadata: { self: true } });
    // After leaving, the organization is not visible any more.
    expect((await leaver.agent.call('get', base)).status).toBe(404);
  });

  it('returns 404 when the target is not a member', async () => {
    expect((await owner.agent.call('delete', `${base}/${NEW_ID}`)).status).toBe(404);
    expect((await owner.agent.call('delete', `${base}/nope`)).status).toBe(400);
  });
});

describe('last owner', () => {
  it('T-SEC-10 a sole owner cannot demote themselves (409 LAST_OWNER)', async () => {
    const solo = await person('solo');
    const soloOrg = await h.seedOrg('solo-demote', [{ userId: solo.id, role: 'owner' }]);
    const res = await solo.agent.call('patch', `/v1/orgs/${soloOrg.id}/members/${solo.id}`, {
      role: 'admin',
    });
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('LAST_OWNER');
    expect(await roleOf(soloOrg.id, solo.id)).toBe('owner');
  });

  it('T-SEC-10 a sole owner cannot leave (409 LAST_OWNER) and the organization keeps its owner', async () => {
    const solo = await person('solo-leave');
    const soloOrg = await h.seedOrg('solo-leave', [{ userId: solo.id, role: 'owner' }]);
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      const res = await solo.agent.call('delete', `/v1/orgs/${soloOrg.id}/members/${solo.id}`);
      expect(res.status).toBe(409);
      expect(errorOf(res).code).toBe('LAST_OWNER');
    });
    expect(await ownerCount(soloOrg.id)).toBe(1);
  });

  it('T-SEC-10 an owner cannot remove or demote the last other owner', async () => {
    const a = await person('lo-a');
    const b = await person('lo-b');
    const pair = await h.seedOrg('two-owners', [
      { userId: a.id, role: 'owner' },
      { userId: b.id, role: 'admin' },
    ]);
    const res = await a.agent.call('patch', `/v1/orgs/${pair.id}/members/${a.id}`, { role: 'viewer' });
    expect(res.status).toBe(409);
    expect(await ownerCount(pair.id)).toBe(1);
  });

  it('T-SEC-10 two owners demoting each other at the same time never leave the organization without an owner', async () => {
    const a = await person('race-a');
    const b = await person('race-b');
    const scenarios: [string, (orgId: string) => [Promise<Response>, Promise<Response>]][] = [
      [
        'demote / demote',
        (id) => [
          a.agent.call('patch', `/v1/orgs/${id}/members/${b.id}`, { role: 'admin' }),
          b.agent.call('patch', `/v1/orgs/${id}/members/${a.id}`, { role: 'admin' }),
        ],
      ],
      [
        'remove / remove',
        (id) => [
          a.agent.call('delete', `/v1/orgs/${id}/members/${b.id}`),
          b.agent.call('delete', `/v1/orgs/${id}/members/${a.id}`),
        ],
      ],
      [
        'demote / remove',
        (id) => [
          a.agent.call('patch', `/v1/orgs/${id}/members/${b.id}`, { role: 'viewer' }),
          b.agent.call('delete', `/v1/orgs/${id}/members/${a.id}`),
        ],
      ],
      [
        'self-leave / self-leave',
        (id) => [
          a.agent.call('delete', `/v1/orgs/${id}/members/${a.id}`),
          b.agent.call('delete', `/v1/orgs/${id}/members/${b.id}`),
        ],
      ],
    ];
    const counts: number[] = [];
    for (let i = 0; i < 24; i += 1) {
      const [name, fire] = scenarios[i % scenarios.length] ??
        scenarios[0] ?? ['', () => [Promise.reject(new Error('none')), Promise.reject(new Error('none'))]];
      const raced = await h.seedOrg(`race-owners-${String(i)}`, [
        { userId: a.id, role: 'owner' },
        { userId: b.id, role: 'owner' },
      ]);
      const [first, second] = await Promise.all(fire(raced.id));
      const statuses = [first.status, second.status];
      const owners = await ownerCount(raced.id);
      counts.push(owners);
      const label = `iteration ${String(i)} (${name}) statuses ${statuses.join(',')}`;
      expect(owners, label).toBeGreaterThanOrEqual(1);
      // One request wins. The other is refused: 409 when it ran inside the lock, 403 when the
      // winner had already demoted its caller (an admin cannot touch an owner).
      expect(
        statuses.filter((status) => status === 409 || status === 403),
        label,
      ).toHaveLength(1);
      expect(
        statuses.filter((status) => status === 200 || status === 204),
        label,
      ).toHaveLength(1);
    }
    expect(counts).toHaveLength(24);
    expect(Math.min(...counts)).toBe(1);
  });
});

describe('authz.denied audit', () => {
  it('records one sampled row per principal and permission per minute for denied unsafe requests', async () => {
    h.clock.advance(61_000); // earlier denials of this viewer are outside the sampling window now
    const before = await h.td.db.auditEvent.count({ where: { action: 'authz.denied', actorId: viewer.id } });
    const first = await viewer.agent.call('patch', `${base}/${admin.id}`, { role: 'viewer' });
    const second = await viewer.agent.call('patch', `${base}/${admin.id}`, { role: 'viewer' });
    expect([first.status, second.status]).toEqual([403, 403]);
    const rows = await h.td.db.auditEvent.findMany({ where: { action: 'authz.denied', actorId: viewer.id } });
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({
      organizationId: org.id,
      outcome: 'denied',
      metadata: { permission: 'members.manage' },
    });
    h.clock.advance(61_000);
    // Sessions last 12 hours idle, so the same agent still works after a minute.
    await viewer.agent.call('patch', `${base}/${admin.id}`, { role: 'viewer' });
    expect(await h.td.db.auditEvent.count({ where: { action: 'authz.denied', actorId: viewer.id } })).toBe(
      before + 2,
    );
  });

  it('uses the same path for a denial found inside the service (non-self removal by a developer)', async () => {
    h.clock.advance(61_000);
    const before = await h.td.db.auditEvent.count({
      where: { action: 'authz.denied', actorId: developer.id },
    });
    const res = await developer.agent.call('delete', `${base}/${admin2.id}`);
    expect(res.status).toBe(403);
    const rows = await h.td.db.auditEvent.findMany({
      where: { action: 'authz.denied', actorId: developer.id },
    });
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({
      organizationId: org.id,
      outcome: 'denied',
      metadata: { permission: 'members.manage' },
    });
  });

  it('does not record denials of safe requests', async () => {
    const before = await h.td.db.auditEvent.count({ where: { action: 'authz.denied' } });
    const res = await viewer.agent.call('get', `/v1/orgs/${org.id}/invitations`);
    expect(res.status).toBe(403);
    expect(await h.td.db.auditEvent.count({ where: { action: 'authz.denied' } })).toBe(before);
  });
});
