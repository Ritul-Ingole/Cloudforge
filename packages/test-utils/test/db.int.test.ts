import { randomBytes } from 'node:crypto';
import { newId } from '@cloudforge/core';
import { Client } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import {
  TEMPLATE_DB,
  createDatabase,
  dropDatabase,
  dropLeftoverTestDatabases,
  resolveAdminUrl,
} from '../src/db.js';
import {
  createFakeClock,
  createTestDatabase,
  expectNoSideEffects,
  factories,
  waitFor,
} from '../src/index.js';

// Two databases created at the same time, as parallel test files do.
const [a, b] = await Promise.all([createTestDatabase(), createTestDatabase()]);

afterAll(async () => {
  await Promise.all([a.drop(), b.drop()]);
});

async function databaseExists(name: string): Promise<boolean> {
  const client = new Client({ connectionString: resolveAdminUrl() });
  await client.connect();
  try {
    const result = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    return result.rowCount === 1;
  } finally {
    await client.end();
  }
}

describe('createTestDatabase', () => {
  it('creates separate, generated database names that are not the dev database', () => {
    expect(a.name).toMatch(/^cloudforge_test_[0-9a-f]{8}$/);
    expect(b.name).toMatch(/^cloudforge_test_[0-9a-f]{8}$/);
    expect(a.name).not.toBe(b.name);
    expect(a.url).not.toBe(b.url);
  });

  it('clones the migrated template', async () => {
    const migrations = await a.db.$queryRawUnsafe<{ count: bigint }[]>(
      'SELECT count(*) AS count FROM _prisma_migrations WHERE finished_at IS NOT NULL',
    );
    expect(Number(migrations[0]?.count)).toBeGreaterThanOrEqual(3);
  });

  it('keeps data in one database invisible to the other', async () => {
    await factories.organization(a.db, { slug: 'only-in-a' });
    expect(await a.db.organization.count({ where: { slug: 'only-in-a' } })).toBe(1);
    expect(await b.db.organization.count({ where: { slug: 'only-in-a' } })).toBe(0);
    expect(await b.db.organization.count()).toBe(0);
  });

  it('lets each database use the same unique value without conflict', async () => {
    await factories.organization(a.db, { slug: 'same-slug' });
    await expect(factories.organization(b.db, { slug: 'same-slug' })).resolves.toMatchObject({
      slug: 'same-slug',
    });
  });
});

describe('database rules', () => {
  it('rejects updating an audit event (append-only trigger)', async () => {
    const event = await a.db.auditEvent.create({
      data: { id: newId(), actorType: 'system', action: 'test.created', outcome: 'success' },
    });
    await expect(
      a.db.auditEvent.update({ where: { id: event.id }, data: { action: 'test.tampered' } }),
    ).rejects.toThrow(/append-only/);
    expect((await a.db.auditEvent.findUniqueOrThrow({ where: { id: event.id } })).action).toBe(
      'test.created',
    );
  });

  it('allows deleting an audit event (retention)', async () => {
    const event = await a.db.auditEvent.create({
      data: { id: newId(), actorType: 'system', action: 'test.deleted', outcome: 'success' },
    });
    await a.db.auditEvent.delete({ where: { id: event.id } });
    expect(await a.db.auditEvent.count({ where: { id: event.id } })).toBe(0);
  });

  it('rejects a project that points at another organization repository (composite foreign key)', async () => {
    const orgA = await factories.organization(a.db);
    const orgB = await factories.organization(a.db);
    const repository = await a.db.repository.create({
      data: {
        id: newId(),
        organizationId: orgA.id,
        provider: 'local_fixture',
        providerRepoId: 'demo-notes',
        fullName: 'fixtures/demo-notes',
        defaultBranch: 'main',
      },
    });

    // Same organization: accepted, so the failure below is caused by the organization mismatch.
    await expect(
      a.db.project.create({
        data: {
          id: newId(),
          organizationId: orgA.id,
          repositoryId: repository.id,
          name: 'Notes',
          slug: 'notes',
        },
      }),
    ).resolves.toMatchObject({ organizationId: orgA.id });

    await expect(
      a.db.project.create({
        data: {
          id: newId(),
          organizationId: orgB.id,
          repositoryId: repository.id,
          name: 'Notes',
          slug: 'notes',
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
  });
});

describe('expectNoSideEffects', () => {
  it('passes when the action only reads', async () => {
    await expect(
      expectNoSideEffects(a.db, ['organizations', 'users'], () => a.db.organization.findMany()),
    ).resolves.toBeUndefined();
  });

  it('fails and names the table when the action inserts a row', async () => {
    await expect(
      expectNoSideEffects(a.db, ['organizations'], () => factories.organization(a.db)),
    ).rejects.toThrow(/row counts changed: organizations \(\d+ -> \d+\)/);
  });

  it('always watches domain_events and outbox_messages', async () => {
    const orgId = (await factories.organization(a.db)).id;
    await expect(
      expectNoSideEffects(a.db, [], () =>
        a.db.domainEvent.create({
          data: {
            id: newId(),
            organizationId: orgId,
            type: 'environment.ready',
            subjectKind: 'environment',
            subjectId: newId(),
            data: {},
          },
        }),
      ),
    ).rejects.toThrow(/domain_events/);
    await expect(
      expectNoSideEffects(a.db, [], () =>
        a.db.outboxMessage.create({
          data: { id: newId(), organizationId: orgId, topic: 'operations', messageType: 'x', payload: {} },
        }),
      ),
    ).rejects.toThrow(/outbox_messages/);
  });

  it('refuses a table name that is not plain snake_case and does not run the action', async () => {
    let ran = false;
    await expect(
      expectNoSideEffects(a.db, ['organizations"; DROP TABLE users; --'], () => {
        ran = true;
        return Promise.resolve();
      }),
    ).rejects.toThrow(/Invalid table name/);
    expect(ran).toBe(false);
    // The users table is still there.
    expect(await a.db.user.count()).toBeGreaterThanOrEqual(0);
  });

  it('passes the error of a failing action through unchanged', async () => {
    await expect(
      expectNoSideEffects(a.db, [], () => Promise.reject(new Error('request failed'))),
    ).rejects.toThrow('request failed');
  });
});

describe('waitFor and the fake clock', () => {
  it('waits for a database row written by someone else', async () => {
    setTimeout(() => {
      void factories.organization(a.db, { slug: 'appears-later' });
    }, 30);
    const org = await waitFor(async () => {
      const found = await a.db.organization.findFirst({ where: { slug: 'appears-later' } });
      return found ?? undefined;
    });
    expect(org.slug).toBe('appears-later');
  });

  it('re-exports createFakeClock', () => {
    const clock = createFakeClock('2027-01-01T00:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('leftover cleanup', () => {
  const hexName = (): string => `cloudforge_test_${randomBytes(4).toString('hex')}`;

  it('drops old unconnected test databases and keeps connected, recent and protected ones', async () => {
    // Other files in the same run create databases stamped "now", so a cutoff in the past is safe.
    const cutoffMs = Date.now() - 10 * 60_000;
    const longAgo = cutoffMs - 60 * 60_000;
    const [stale, connected, recent] = [hexName(), hexName(), hexName()] as const;
    await createDatabase(stale, { template: TEMPLATE_DB, createdAtMs: longAgo });
    await createDatabase(connected, { template: TEMPLATE_DB, createdAtMs: longAgo });
    await createDatabase(recent, { template: TEMPLATE_DB });

    const adminUrl = resolveAdminUrl();
    const open = new Client({ connectionString: adminUrl.replace(/\/[^/]*$/, `/${connected}`) });
    await open.connect();
    try {
      const dropped = await dropLeftoverTestDatabases(cutoffMs);
      expect(dropped).toContain(stale);
      expect(dropped).not.toContain(connected);
      expect(dropped).not.toContain(recent);
      expect(dropped).not.toContain(TEMPLATE_DB);
      expect(dropped).not.toContain(a.name);
      expect(dropped).not.toContain(b.name);

      expect(await databaseExists(stale)).toBe(false);
      expect(await databaseExists(connected)).toBe(true);
      expect(await databaseExists(recent)).toBe(true);
      expect(await databaseExists(TEMPLATE_DB)).toBe(true);
      expect(await databaseExists('cloudforge')).toBe(true);
      expect(await databaseExists('postgres')).toBe(true);
    } finally {
      await open.end();
      await dropDatabase(connected);
      await dropDatabase(recent);
      await dropDatabase(stale);
    }
  });
});
