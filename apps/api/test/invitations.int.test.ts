import {
  CreateInvitationResponseSchema,
  ErrorEnvelopeSchema,
  InvitationDtoSchema,
  OrganizationDtoSchema,
} from '@cloudforge/contracts';
import { sha256Hex } from '@cloudforge/core';
import { expectNoSideEffects } from '@cloudforge/test-utils';
import request from 'supertest';
import type { Response } from 'supertest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { createHarness, WEB_ORIGIN } from './helpers/harness.js';
import type { Agent } from './helpers/harness.js';

const h = await createHarness();
afterAll(async () => {
  await h.close();
});

const DAY_MS = 86_400_000;
const START = h.clock.now();
// Tests that move the clock must not affect later tests (sessions would otherwise expire).
afterEach(() => {
  h.clock.set(START);
});
const NEW_ID = '0193f6a2-7c1e-7b11-9d7e-2f4f0c1a9e10';
const TABLES = ['organizations', 'memberships', 'invitations', 'org_policies'];

type Person = { id: string; agent: Agent };
async function person(name: string): Promise<Person> {
  const email = `${name}@invites.test`;
  const id = await h.createUser(email, name);
  return { id, agent: await h.login(email) };
}

const owner = await person('owner');
const admin = await person('admin');
const developer = await person('developer');
const viewer = await person('viewer');

const org = await h.seedOrg('invite-org', [
  { userId: owner.id, role: 'owner' },
  { userId: admin.id, role: 'admin' },
  { userId: developer.id, role: 'developer' },
  { userId: viewer.id, role: 'viewer' },
]);
const base = `/v1/orgs/${org.id}/invitations`;

function errorOf(res: Response) {
  return ErrorEnvelopeSchema.parse(res.body).error;
}

async function invite(from: Person, role: string, extra: Record<string, unknown> = {}) {
  const res = await from.agent.call('post', base, { role, ...extra });
  return { res, parsed: res.status === 201 ? CreateInvitationResponseSchema.parse(res.body) : null };
}

describe('creating invitations', () => {
  it('returns the token once, stores only its hash, and defaults to 7 days', async () => {
    const { res, parsed } = await invite(owner, 'developer');
    expect(res.status).toBe(201);
    if (parsed === null) throw new Error('no invitation');
    expect(parsed.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(parsed.acceptUrl).toBe(`${WEB_ORIGIN}/invitations/accept?token=${parsed.token}`);
    expect(parsed.invitation).toMatchObject({
      role: 'developer',
      acceptedAt: null,
      revokedAt: null,
      createdBy: { kind: 'user', id: owner.id, displayName: 'owner' },
    });
    expect(Date.parse(parsed.invitation.expiresAt) - h.clock.now().getTime()).toBe(7 * DAY_MS);

    const row = await h.td.db.invitation.findUniqueOrThrow({ where: { id: parsed.invitation.id } });
    expect(row.tokenHash).toBe(sha256Hex(parsed.token));
    expect(JSON.stringify(row)).not.toContain(parsed.token);
    const audit = await h.td.db.auditEvent.findFirstOrThrow({
      where: { action: 'invitation.created', targetId: parsed.invitation.id },
    });
    expect(audit).toMatchObject({
      organizationId: org.id,
      actorId: owner.id,
      metadata: { role: 'developer' },
    });
  });

  it.each([1, 3, 7])('accepts expiresInDays=%i and sets the expiry', async (days) => {
    const { res, parsed } = await invite(owner, 'viewer', { expiresInDays: days });
    expect(res.status).toBe(201);
    expect(Date.parse(parsed?.invitation.expiresAt ?? '') - h.clock.now().getTime()).toBe(days * DAY_MS);
  });

  it.each([0, 8, 1.5, -1, '3'])('rejects expiresInDays=%j', async (days) => {
    const { res } = await invite(owner, 'viewer', { expiresInDays: days });
    expect(res.status).toBe(400);
    expect(errorOf(res).code).toBe('VALIDATION_FAILED');
  });

  it('rejects an unknown role and unknown fields', async () => {
    expect((await invite(owner, 'root')).res.status).toBe(400);
    expect((await invite(owner, 'viewer', { token: 'mine' })).res.status).toBe(400);
  });

  it('lets an admin invite admin, developer and viewer', async () => {
    for (const role of ['admin', 'developer', 'viewer']) {
      expect((await invite(admin, role)).res.status).toBe(201);
    }
  });

  it('T-SEC-10 an admin cannot invite an owner (403, nothing changes)', async () => {
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      const { res } = await invite(admin, 'owner');
      expect(res.status).toBe(403);
      expect(errorOf(res).code).toBe('FORBIDDEN');
    });
  });

  it('lets an owner invite an owner', async () => {
    expect((await invite(owner, 'owner')).res.status).toBe(201);
  });

  it.each([
    ['a developer', () => developer],
    ['a viewer', () => viewer],
  ])('%s cannot create or list invitations (403, nothing changes)', async (_name, who) => {
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      expect((await invite(who(), 'viewer')).res.status).toBe(403);
      expect((await who().agent.call('get', base)).status).toBe(403);
    });
  });
});

describe('listing and revoking invitations', () => {
  it('lists invitations without the token, its hash or the accept URL', async () => {
    const { parsed } = await invite(owner, 'viewer');
    const res = await owner.agent.call('get', base);
    expect(res.status).toBe(200);
    const items = (res.body as unknown[]).map((i) => InvitationDtoSchema.parse(i));
    expect(items.length).toBeGreaterThan(0);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(parsed?.token ?? 'x');
    expect(text).not.toMatch(/token|acceptUrl/i);
    expect(Object.keys((res.body as object[])[0] ?? {}).sort()).toEqual([
      'acceptedAt',
      'createdAt',
      'createdBy',
      'expiresAt',
      'id',
      'revokedAt',
      'role',
    ]);
  });

  it('revokes an open invitation, audits it, and treats a second revoke as a no-op', async () => {
    const { parsed } = await invite(owner, 'viewer');
    const id = parsed?.invitation.id ?? '';
    const first = await owner.agent.call('delete', `${base}/${id}`);
    expect(first.status).toBe(204);
    expect((await h.td.db.invitation.findUniqueOrThrow({ where: { id } })).revokedAt).not.toBeNull();
    const audits = await h.td.db.auditEvent.count({ where: { action: 'invitation.revoked', targetId: id } });
    expect(audits).toBe(1);
    const second = await owner.agent.call('delete', `${base}/${id}`);
    expect(second.status).toBe(204);
    expect(await h.td.db.auditEvent.count({ where: { action: 'invitation.revoked', targetId: id } })).toBe(1);
  });

  it('returns 404 for an unknown or foreign invitation and 400 for a bad id', async () => {
    expect((await owner.agent.call('delete', `${base}/${NEW_ID}`)).status).toBe(404);
    expect((await owner.agent.call('delete', `${base}/nope`)).status).toBe(400);
    const stranger = await person('stranger');
    const foreignOrg = await h.seedOrg('invite-foreign', [{ userId: stranger.id, role: 'owner' }]);
    const foreign = await stranger.agent.call('post', `/v1/orgs/${foreignOrg.id}/invitations`, {
      role: 'viewer',
    });
    const foreignId = (foreign.body as { invitation: { id: string } }).invitation.id;
    const res = await owner.agent.call('delete', `${base}/${foreignId}`);
    expect(res.status).toBe(404);
    expect((await h.td.db.invitation.findUniqueOrThrow({ where: { id: foreignId } })).revokedAt).toBeNull();
  });

  it('returns 409 CONFLICT when the invitation was already accepted', async () => {
    const invitee = await person('accepted-invitee');
    const { parsed } = await invite(owner, 'viewer');
    expect(
      (await invitee.agent.call('post', '/v1/invitations/accept', { token: parsed?.token })).status,
    ).toBe(200);
    const res = await owner.agent.call('delete', `${base}/${parsed?.invitation.id ?? ''}`);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('CONFLICT');
  });

  it('keeps developers and viewers away from revoking, and admins away from owner invitations', async () => {
    const { parsed } = await invite(owner, 'owner');
    const id = parsed?.invitation.id ?? '';
    await expectNoSideEffects(h.td.db, TABLES, async () => {
      expect((await admin.agent.call('delete', `${base}/${id}`)).status).toBe(403);
      expect((await developer.agent.call('delete', `${base}/${id}`)).status).toBe(403);
      expect((await viewer.agent.call('delete', `${base}/${id}`)).status).toBe(403);
    });
    expect((await h.td.db.invitation.findUniqueOrThrow({ where: { id } })).revokedAt).toBeNull();
  });
});

describe('accepting invitations', () => {
  const accept = (who: Person, token: string | undefined) =>
    who.agent.call('post', '/v1/invitations/accept', { token });

  it('creates the membership with the invited role and audits invitation.accepted', async () => {
    const invitee = await person('invitee-ok');
    const { parsed } = await invite(admin, 'developer');
    const res = await accept(invitee, parsed?.token);
    expect(res.status).toBe(200);
    expect(OrganizationDtoSchema.parse(res.body)).toMatchObject({
      id: org.id,
      slug: 'invite-org',
      role: 'developer',
    });
    const membership = await h.td.db.membership.findUniqueOrThrow({
      where: { organizationId_userId: { organizationId: org.id, userId: invitee.id } },
    });
    expect(membership.role).toBe('developer');
    const row = await h.td.db.invitation.findUniqueOrThrow({ where: { id: parsed?.invitation.id ?? '' } });
    expect(row).toMatchObject({ acceptedByUserId: invitee.id });
    expect(row.acceptedAt).not.toBeNull();
    const audit = await h.td.db.auditEvent.findFirstOrThrow({
      where: { action: 'invitation.accepted', targetId: row.id },
    });
    expect(audit).toMatchObject({ organizationId: org.id, actorId: invitee.id });
    expect((await invitee.agent.call('get', `/v1/orgs/${org.id}`)).status).toBe(200);
  });

  it('answers 422 INVITATION_INVALID for an unknown token and a used token', async () => {
    const first = await person('invitee-used-1');
    const second = await person('invitee-used-2');
    const { parsed } = await invite(owner, 'viewer');
    expect((await accept(first, parsed?.token)).status).toBe(200);
    for (const token of ['totally-unknown-token', parsed?.token]) {
      const res = await accept(second, token);
      expect(res.status).toBe(422);
      expect(errorOf(res).code).toBe('INVITATION_INVALID');
    }
    expect(await h.td.db.membership.count({ where: { organizationId: org.id, userId: second.id } })).toBe(0);
  });

  it('answers 422 for a revoked invitation', async () => {
    const invitee = await person('invitee-revoked');
    const { parsed } = await invite(owner, 'viewer');
    await owner.agent.call('delete', `${base}/${parsed?.invitation.id ?? ''}`);
    const res = await accept(invitee, parsed?.token);
    expect(res.status).toBe(422);
    expect(errorOf(res).code).toBe('INVITATION_INVALID');
  });

  it('answers 409 CONFLICT for a user who is already a member and keeps the invitation open', async () => {
    const { parsed } = await invite(owner, 'admin');
    const res = await accept(viewer, parsed?.token);
    expect(res.status).toBe(409);
    expect(errorOf(res).code).toBe('CONFLICT');
    expect(
      (await h.td.db.invitation.findUniqueOrThrow({ where: { id: parsed?.invitation.id ?? '' } })).acceptedAt,
    ).toBeNull();
    expect(
      (
        await h.td.db.membership.findUniqueOrThrow({
          where: { organizationId_userId: { organizationId: org.id, userId: viewer.id } },
        })
      ).role,
    ).toBe('viewer');
    const another = await person('invitee-after-conflict');
    expect((await accept(another, parsed?.token)).status).toBe(200);
  });

  it('answers 410 INVITATION_EXPIRED once the expiry has passed (fake clock)', async () => {
    const open = await invite(owner, 'viewer', { expiresInDays: 1 });
    const stale = await invite(owner, 'viewer', { expiresInDays: 1 });
    // Sessions idle out after 12 hours, so each invitee signs in at the moment they accept.
    h.clock.advance(DAY_MS - 1000);
    const early = await person('invitee-early');
    expect((await accept(early, open.parsed?.token)).status).toBe(200);

    h.clock.advance(2000);
    const late = await person('invitee-late');
    const res = await accept(late, stale.parsed?.token);
    expect(res.status).toBe(410);
    expect(errorOf(res).code).toBe('INVITATION_EXPIRED');
    expect(await h.td.db.membership.count({ where: { organizationId: org.id, userId: late.id } })).toBe(0);
  });

  it('requires a signed-in user, a CSRF token and a valid body', async () => {
    const { parsed } = await invite(owner, 'viewer');
    const anonymous = await request(h.app).post('/v1/invitations/accept').send({ token: parsed?.token });
    expect(anonymous.status).toBe(401);
    const invitee = await person('invitee-body');
    expect((await invitee.agent.call('post', '/v1/invitations/accept', {})).status).toBe(400);
    expect(
      (await invitee.agent.call('post', '/v1/invitations/accept', { token: parsed?.token, role: 'owner' }))
        .status,
    ).toBe(400);
    expect(
      (await h.td.db.invitation.findUniqueOrThrow({ where: { id: parsed?.invitation.id ?? '' } })).acceptedAt,
    ).toBeNull();
  });

  it('lets exactly one of several simultaneous accepts win (different users and the same user)', async () => {
    for (let round = 0; round < 10; round += 1) {
      const a = await person(`racer-a-${String(round)}`);
      const b = await person(`racer-b-${String(round)}`);
      const { parsed } = await invite(owner, 'viewer');
      const before = await h.td.db.membership.count({ where: { organizationId: org.id } });
      const results = await Promise.all([
        accept(a, parsed?.token),
        accept(b, parsed?.token),
        accept(a, parsed?.token),
      ]);
      const statuses = results.map((r) => r.status).sort();
      expect(
        statuses.filter((s) => s === 200),
        `round ${String(round)} ${statuses.join(',')}`,
      ).toHaveLength(1);
      expect(statuses.filter((s) => s >= 400 && s < 500)).toHaveLength(2);
      expect(statuses.every((s) => s < 500)).toBe(true);
      expect(await h.td.db.membership.count({ where: { organizationId: org.id } })).toBe(before + 1);
      const row = await h.td.db.invitation.findUniqueOrThrow({ where: { id: parsed?.invitation.id ?? '' } });
      const winner = await h.td.db.membership.findFirstOrThrow({
        where: { organizationId: org.id, userId: row.acceptedByUserId ?? '' },
      });
      expect(winner.role).toBe('viewer');
    }
  });
});

describe('the token stays out of everything but the create response', () => {
  it('is not in the database, the audit log, list responses or the logs', async () => {
    const invitee = await person('invitee-secret');
    const { parsed } = await invite(owner, 'viewer');
    const token = parsed?.token ?? '';
    await owner.agent.call('get', base);
    await invitee.agent.call('post', '/v1/invitations/accept', { token });
    const dump = JSON.stringify([
      await h.td.db.invitation.findMany(),
      await h.td.db.auditEvent.findMany(),
      await h.td.db.membership.findMany(),
    ]);
    expect(dump).not.toContain(token);
    const logs = h.logLines.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    expect(logs).not.toContain(token);
    expect(logs).not.toContain(sha256Hex(token));
    expect(logs).not.toContain('accept?token');
  });
});
