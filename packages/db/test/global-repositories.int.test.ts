import { newId } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '../src/index.js';
import { createTestDatabase } from './helpers/test-db.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 2 });

afterAll(async () => {
  await db.close();
  await td.drop();
});

const at = (iso: string): Date => new Date(iso);
const hash = (char: string): string => char.repeat(64);

describe('global users repository', () => {
  it('creates a user and finds it by id, email and GitHub id', async () => {
    const user = await db.global.users.create({
      email: 'alice@acme.test',
      displayName: 'Alice',
      githubUserId: 9_007_199_254_740_993n,
      githubLogin: 'alice',
    });
    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect((await db.global.users.findById(user.id))?.email).toBe('alice@acme.test');
    expect((await db.global.users.findByEmail('alice@acme.test'))?.id).toBe(user.id);
    expect((await db.global.users.findByGithubUserId(9_007_199_254_740_993n))?.id).toBe(user.id);
  });

  it('returns null for unknown ids', async () => {
    expect(await db.global.users.findById(newId())).toBeNull();
    expect(await db.global.users.findByEmail('nobody@acme.test')).toBeNull();
    expect(await db.global.users.findByGithubUserId(1n)).toBeNull();
  });

  it('updates a user and returns null when the user does not exist', async () => {
    const user = await db.global.users.create({ email: 'bob@acme.test', displayName: 'Bob' });
    const updated = await db.global.users.update(user.id, {
      displayName: 'Robert',
      lastLoginAt: at('2027-01-02T00:00:00Z'),
    });
    expect(updated).toMatchObject({ id: user.id, displayName: 'Robert' });
    expect(updated?.lastLoginAt?.toISOString()).toBe('2027-01-02T00:00:00.000Z');
    expect(await db.global.users.update(newId(), { displayName: 'Ghost' })).toBeNull();
  });
});

describe('global sessions repository', () => {
  it('creates, finds by token hash, touches and revokes a session', async () => {
    const user = await db.global.users.create({ email: 'carol@acme.test', displayName: 'Carol' });
    const session = await db.global.sessions.create({
      userId: user.id,
      tokenHash: hash('a'),
      lastSeenAt: at('2027-01-01T00:00:00Z'),
      idleExpiresAt: at('2027-01-01T12:00:00Z'),
      absoluteExpiresAt: at('2027-01-08T00:00:00Z'),
    });
    expect((await db.global.sessions.findByTokenHash(hash('a')))?.id).toBe(session.id);
    expect(await db.global.sessions.findByTokenHash(hash('b'))).toBeNull();

    const touched = await db.global.sessions.touch(session.id, {
      lastSeenAt: at('2027-01-01T06:00:00Z'),
      idleExpiresAt: at('2027-01-01T18:00:00Z'),
    });
    expect(touched?.idleExpiresAt.toISOString()).toBe('2027-01-01T18:00:00.000Z');
    expect(
      await db.global.sessions.touch(newId(), {
        lastSeenAt: at('2027-01-01T06:00:00Z'),
        idleExpiresAt: at('2027-01-01T18:00:00Z'),
      }),
    ).toBeNull();

    expect(await db.global.sessions.revoke(session.id, at('2027-01-01T07:00:00Z'))).toBe(true);
    expect(await db.global.sessions.revoke(session.id, at('2027-01-01T08:00:00Z'))).toBe(false);
    expect((await db.global.sessions.findByTokenHash(hash('a')))?.revokedAt?.toISOString()).toBe(
      '2027-01-01T07:00:00.000Z',
    );
  });
});

describe('global organizations repository', () => {
  it('creates and finds organizations by id and slug', async () => {
    const org = await db.global.organizations.create({ slug: 'find-me', name: 'Find Me' });
    expect((await db.global.organizations.findById(org.id))?.slug).toBe('find-me');
    expect((await db.global.organizations.findBySlug('find-me'))?.id).toBe(org.id);
    expect(await db.global.organizations.findById(newId())).toBeNull();
    expect(await db.global.organizations.findBySlug('missing-org')).toBeNull();
  });

  it('rejects a slug that breaks the slug check', async () => {
    await expect(db.global.organizations.create({ slug: 'A', name: 'Bad' })).rejects.toThrow();
  });

  it('lists a user organizations with their role, ordered by slug', async () => {
    const user = await db.global.users.create({ email: 'dave@acme.test', displayName: 'Dave' });
    const zed = await db.global.organizations.create({ slug: 'zed-org', name: 'Zed' });
    const abe = await db.global.organizations.create({ slug: 'abe-org', name: 'Abe' });
    const other = await db.global.organizations.create({ slug: 'other-org', name: 'Other' });
    await db.forOrg(zed.id).memberships.create({ userId: user.id, role: 'viewer' });
    await db.forOrg(abe.id).memberships.create({ userId: user.id, role: 'admin' });

    const listed = await db.global.organizations.listByMember(user.id);
    expect(listed.map((entry) => [entry.organization.slug, entry.role])).toEqual([
      ['abe-org', 'admin'],
      ['zed-org', 'viewer'],
    ]);
    expect(listed.some((entry) => entry.organization.id === other.id)).toBe(false);
    expect(await db.global.organizations.listByMember(newId())).toEqual([]);
  });
});

describe('global inbound webhooks repository', () => {
  const input = {
    provider: 'github',
    deliveryId: 'delivery-1',
    event: 'push',
    status: 'received' as const,
    payloadDigest: hash('c'),
  };

  it('records a delivery, finds it, and rejects a duplicate delivery id', async () => {
    const row = await db.global.inboundWebhooks.create(input);
    expect((await db.global.inboundWebhooks.findByDelivery('github', 'delivery-1'))?.id).toBe(row.id);
    expect(await db.global.inboundWebhooks.findByDelivery('github', 'delivery-2')).toBeNull();
    expect(await db.global.inboundWebhooks.findByDelivery('other', 'delivery-1')).toBeNull();
    await expect(db.global.inboundWebhooks.create(input)).rejects.toMatchObject({ code: 'P2002' });
  });

  it('marks a delivery processed or failed and returns null for an unknown id', async () => {
    const row = await db.global.inboundWebhooks.create({ ...input, deliveryId: 'delivery-3' });
    const processed = await db.global.inboundWebhooks.markStatus(
      row.id,
      'processed',
      at('2027-01-01T00:00:00Z'),
    );
    expect(processed).toMatchObject({ status: 'processed', errorCode: null });
    const failed = await db.global.inboundWebhooks.markStatus(
      row.id,
      'failed',
      at('2027-01-01T00:01:00Z'),
      'webhook.bad_payload',
    );
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'webhook.bad_payload' });
    expect(
      await db.global.inboundWebhooks.markStatus(newId(), 'ignored', at('2027-01-01T00:00:00Z')),
    ).toBeNull();
  });
});

describe('global GitHub installation lookup', () => {
  it('resolves an installation id to its organization', async () => {
    const org = await db.global.organizations.create({ slug: 'gh-org', name: 'GH' });
    await td.db.githubInstallation.create({
      data: {
        id: newId(),
        organizationId: org.id,
        installationId: 424_242n,
        accountLogin: 'gh-org',
        accountType: 'Organization',
        repositorySelection: 'all',
        permissions: {},
      },
    });
    expect((await db.global.githubInstallations.findByInstallationId(424_242n))?.organizationId).toBe(org.id);
    expect(await db.global.githubInstallations.findByInstallationId(1n)).toBeNull();
  });
});

describe('global event cursors repository', () => {
  it('starts empty, advances, and never moves backwards', async () => {
    expect(await db.global.eventCursors.get('relay')).toBeNull();
    expect(await db.global.eventCursors.advance('relay', 5n)).toBe(5n);
    expect(await db.global.eventCursors.advance('relay', 3n)).toBe(5n);
    expect(await db.global.eventCursors.advance('relay', 9n)).toBe(9n);
    expect((await db.global.eventCursors.get('relay'))?.lastSeq).toBe(9n);
    expect(await db.global.eventCursors.get('webhooks')).toBeNull();
  });
});

describe('forOrg', () => {
  it('refuses an organization id that is not a UUID', () => {
    expect(() => db.forOrg('not-a-uuid')).toThrow(/organization id/);
    expect(() => db.forOrg('')).toThrow(/organization id/);
  });
});
