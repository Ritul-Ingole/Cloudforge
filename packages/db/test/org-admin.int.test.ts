import { newId, sha256Hex } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb, lockOwnerMemberships } from '../src/index.js';
import { createTestDatabase } from './helpers/test-db.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 4 });

afterAll(async () => {
  await db.close();
  await td.drop();
});

describe('organizations.update', () => {
  it('renames an organization and returns null for an unknown id', async () => {
    const org = await db.global.organizations.create({ slug: 'rename-me', name: 'Before' });
    expect((await db.global.organizations.update(org.id, { name: 'After' }))?.name).toBe('After');
    expect((await db.global.organizations.findById(org.id))?.name).toBe('After');
    expect(await db.global.organizations.update(newId(), { name: 'Nobody' })).toBeNull();
  });
});

describe('lockOwnerMemberships', () => {
  it('returns the owner user ids in order and ignores other roles and other organizations', async () => {
    const org = await db.global.organizations.create({ slug: 'lock-org', name: 'Lock' });
    const other = await db.global.organizations.create({ slug: 'lock-other', name: 'Other' });
    const users = await Promise.all(
      ['a', 'b', 'c', 'd'].map((n) => db.global.users.create({ displayName: n, email: `${n}@lock.test` })),
    );
    const [a, b, c, d] = users;
    if (a === undefined || b === undefined || c === undefined || d === undefined) throw new Error('setup');
    await db.forOrg(org.id).memberships.create({ userId: a.id, role: 'owner' });
    await db.forOrg(org.id).memberships.create({ userId: b.id, role: 'owner' });
    await db.forOrg(org.id).memberships.create({ userId: c.id, role: 'admin' });
    await db.forOrg(other.id).memberships.create({ userId: d.id, role: 'owner' });
    const owners = await db.withTransaction((tx) => lockOwnerMemberships(tx, org.id));
    expect(owners).toEqual([a.id, b.id].sort());
  });

  it('makes a second transaction wait until the first one ends', async () => {
    const org = await db.global.organizations.create({ slug: 'lock-wait', name: 'Wait' });
    const user = await db.global.users.create({ displayName: 'w', email: 'w@lock.test' });
    await db.forOrg(org.id).memberships.create({ userId: user.id, role: 'owner' });
    const order: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = db.withTransaction(async (tx) => {
      await lockOwnerMemberships(tx, org.id);
      order.push('first locked');
      await held;
      order.push('first done');
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const second = db.withTransaction(async (tx) => {
      await lockOwnerMemberships(tx, org.id);
      order.push('second locked');
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(order).toEqual(['first locked']);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(['first locked', 'first done', 'second locked']);
  });
});

describe('invitationsLookup.findByTokenHash', () => {
  it('returns only id, organization, expiry and status', async () => {
    const org = await db.global.organizations.create({ slug: 'inv-lookup', name: 'Inv' });
    const user = await db.global.users.create({ displayName: 'i', email: 'i@lookup.test' });
    const expiresAt = new Date('2027-01-12T00:00:00.000Z');
    const hash = sha256Hex('token-open');
    const inv = await db.forOrg(org.id).invitations.create({
      role: 'viewer',
      tokenHash: hash,
      createdByUserId: user.id,
      expiresAt,
    });
    const found = await db.global.invitationsLookup.findByTokenHash(hash);
    expect(found).toEqual({ id: inv.id, organizationId: org.id, expiresAt, status: 'open' });
    expect(await db.global.invitationsLookup.findByTokenHash(sha256Hex('unknown'))).toBeNull();

    await db.forOrg(org.id).invitations.revoke(inv.id, new Date());
    expect((await db.global.invitationsLookup.findByTokenHash(hash))?.status).toBe('revoked');
  });

  it('reports accepted invitations', async () => {
    const org = await db.global.organizations.create({ slug: 'inv-accepted', name: 'Inv2' });
    const user = await db.global.users.create({ displayName: 'j', email: 'j@lookup.test' });
    const hash = sha256Hex('token-accepted');
    const inv = await db.forOrg(org.id).invitations.create({
      role: 'viewer',
      tokenHash: hash,
      createdByUserId: user.id,
      expiresAt: new Date('2027-01-12T00:00:00.000Z'),
    });
    await db.forOrg(org.id).invitations.markAccepted(inv.id, user.id, new Date());
    expect((await db.global.invitationsLookup.findByTokenHash(hash))?.status).toBe('accepted');
  });
});
