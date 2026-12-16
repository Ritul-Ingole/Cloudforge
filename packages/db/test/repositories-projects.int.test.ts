import { newId } from '@cloudforge/core';
import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '../src/index.js';
import { createTestDatabase, seedEnvironment, seedGithubOrg } from './helpers/test-db.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 2 });

afterAll(async () => {
  await db.close();
  await td.drop();
});

const at = new Date('2027-03-01T10:00:00Z');
const orgA = await seedGithubOrg(td.db, { providerRepoId: '100' });
const orgB = await seedGithubOrg(td.db, { providerRepoId: '100' });
const A = db.forOrg(orgA.organizationId);
const B = db.forOrg(orgB.organizationId);

const reviveFields = (o: Partial<Parameters<typeof A.repositories.revive>[1]> = {}) => ({
  githubInstallationId: null,
  fullName: 'fixtures/demo-notes',
  defaultBranch: 'main',
  isPrivate: false,
  trustedForBuild: true,
  connectedByUserId: null,
  ...o,
});

const fields = (o: Partial<Parameters<typeof A.repositories.create>[0]> = {}) => ({
  provider: 'local_fixture' as const,
  providerRepoId: 'fixture:demo-notes',
  githubInstallationId: null,
  fullName: 'fixtures/demo-notes',
  defaultBranch: 'main',
  isPrivate: false,
  trustedForBuild: true,
  connectedByUserId: null,
  ...o,
});

describe('repositories: create, get, revive, trust, disconnect', () => {
  it('creates a row and finds it by provider id in this organization only', async () => {
    const row = await A.repositories.create(fields());
    expect(await A.repositories.get(row.id)).toMatchObject({
      fullName: 'fixtures/demo-notes',
      trustedForBuild: true,
    });
    expect(await B.repositories.get(row.id)).toBeNull();
    expect((await A.repositories.findByProviderRepoId('local_fixture', 'fixture:demo-notes'))?.id).toBe(
      row.id,
    );
    expect(await B.repositories.findByProviderRepoId('local_fixture', 'fixture:demo-notes')).toBeNull();
    // The same provider id can exist in another organization.
    expect((await B.repositories.create(fields())).id).not.toBe(row.id);
  });

  it('rejects a second row with the same provider id in one organization', async () => {
    await expect(A.repositories.create(fields())).rejects.toMatchObject({ code: 'P2002' });
  });

  it('disconnects once, then revives the same row with fresh fields', async () => {
    const row = await A.repositories.create(
      fields({ providerRepoId: 'fixture:node-single', fullName: 'fixtures/node-single' }),
    );
    expect(await A.repositories.disconnect(row.id, at)).toBe(true);
    expect(await A.repositories.disconnect(row.id, at)).toBe(false);
    expect(await B.repositories.disconnect(row.id, at)).toBe(false);
    expect(await B.repositories.revive(row.id, reviveFields())).toBeNull();
    const revived = await A.repositories.revive(
      row.id,
      reviveFields({ trustedForBuild: false, fullName: 'renamed' }),
    );
    expect(revived).toMatchObject({
      id: row.id,
      disconnectedAt: null,
      trustedForBuild: false,
      fullName: 'renamed',
    });
    // Not disconnected any more, so a second revive matches nothing.
    expect(await A.repositories.revive(row.id, reviveFields())).toBeNull();
  });

  it('sets trust only inside this organization', async () => {
    const row = await A.repositories.create(fields({ providerRepoId: 'fixture:compose-basic' }));
    expect(await B.repositories.setTrusted(row.id, false)).toBeNull();
    expect(await A.repositories.setTrusted(row.id, false)).toMatchObject({
      id: row.id,
      trustedForBuild: false,
    });
  });

  it('pages newest first, hides disconnected rows by default, and keeps organizations apart', async () => {
    const org = await seedGithubOrg(td.db, { providerRepoId: '900' });
    const scoped = db.forOrg(org.organizationId);
    const second = await scoped.repositories.create(fields({ providerRepoId: 'fixture:b' }));
    const third = await scoped.repositories.create(fields({ providerRepoId: 'fixture:c' }));
    await scoped.repositories.disconnect(third.id, at);
    const all = await scoped.repositories.listPage({ includeDisconnected: true }, { after: null, take: 10 });
    expect(all.map((r) => r.id)).toEqual([third.id, second.id, org.repository.id]);
    const visible = await scoped.repositories.listPage(
      { includeDisconnected: false },
      { after: null, take: 10 },
    );
    expect(visible.map((r) => r.id)).toEqual([second.id, org.repository.id]);
    const afterThird = await scoped.repositories.listPage(
      { includeDisconnected: true },
      { after: { createdAt: third.createdAt, id: third.id }, take: 10 },
    );
    expect(afterThird.map((r) => r.id)).toEqual([second.id, org.repository.id]);
    const others = await A.repositories.listPage({ includeDisconnected: true }, { after: null, take: 50 });
    expect(others.some((r) => r.organizationId !== orgA.organizationId)).toBe(false);
  });

  it('tells which provider repositories are connected under an installation', async () => {
    const set = await A.repositories.connectedProviderRepoIds(orgA.installationRowId, ['100', '999']);
    expect([...set]).toEqual(['100']);
    expect((await B.repositories.connectedProviderRepoIds(orgA.installationRowId, ['100'])).size).toBe(0);
  });
});

describe('githubInstallations (tenant)', () => {
  const info = {
    accountLogin: 'octo-org',
    accountType: 'Organization',
    repositorySelection: 'selected' as const,
    permissions: { contents: 'read' },
    suspendedAt: null,
  };

  it('links, refreshes, lists and gets within one organization', async () => {
    const org = await seedGithubOrg(td.db);
    const scoped = db.forOrg(org.organizationId);
    expect((await scoped.githubInstallations.list()).map((i) => i.id)).toEqual([org.installationRowId]);
    const first = await scoped.githubInstallations.upsert(990001n, info);
    expect(first.created).toBe(true);
    const again = await scoped.githubInstallations.upsert(990001n, {
      ...info,
      accountLogin: 'renamed',
      suspendedAt: at,
    });
    expect(again).toMatchObject({ created: false, row: { id: first.row.id, accountLogin: 'renamed' } });
    expect(again.row.suspendedAt).toEqual(at);
    expect((await scoped.githubInstallations.get(first.row.id))?.accountLogin).toBe('renamed');
    expect(await B.githubInstallations.get(first.row.id)).toBeNull();
    expect((await B.githubInstallations.list()).some((i) => i.id === first.row.id)).toBe(false);
  });

  it('refuses an installation that another organization already owns, and revives a deleted one', async () => {
    const org = await seedGithubOrg(td.db);
    const scoped = db.forOrg(org.organizationId);
    await expect(B.githubInstallations.upsert(org.installationId, info)).rejects.toMatchObject({
      code: 'P2002',
    });
    await db.global.githubInstallations.markDeleted(org.installationId, at);
    expect(await scoped.githubInstallations.get(org.installationRowId)).toBeNull();
    expect((await scoped.githubInstallations.list()).length).toBe(0);
    const revived = await scoped.githubInstallations.upsert(org.installationId, info);
    expect(revived).toMatchObject({ created: false, row: { id: org.installationRowId, deletedAt: null } });
  });
});

describe('projects', () => {
  it('creates, reads, renames and archives inside one organization', async () => {
    const created = await A.projects.create({
      repositoryId: orgA.repository.id,
      name: 'Alpha',
      slug: 'alpha',
      rootPath: '.',
    });
    expect(created.latestAnalysis).toBeNull();
    expect((await A.projects.get(created.id))?.slug).toBe('alpha');
    expect(await B.projects.get(created.id)).toBeNull();
    expect((await A.projects.getBySlug('alpha'))?.id).toBe(created.id);
    expect(await B.projects.getBySlug('alpha')).toBeNull();
    await expect(
      A.projects.create({ repositoryId: orgA.repository.id, name: 'Again', slug: 'alpha', rootPath: '.' }),
    ).rejects.toMatchObject({ code: 'P2002' });
    expect(await B.projects.rename(created.id, 'Hijacked')).toBe(false);
    expect(await A.projects.rename(created.id, 'Alpha 2')).toBe(true);
    expect(await B.projects.archive(created.id, at)).toBe(false);
    expect(await A.projects.archive(created.id, at)).toBe(true);
    expect(await A.projects.archive(created.id, at)).toBe(false);
    expect(await A.projects.get(created.id)).toMatchObject({ name: 'Alpha 2', archivedAt: at });
  });

  it('pages by name and by newest, with filters, in this organization only', async () => {
    const org = await seedGithubOrg(td.db);
    const scoped = db.forOrg(org.organizationId);
    const other = await scoped.repositories.create(fields({ providerRepoId: 'fixture:other' }));
    const names = ['delta', 'alpha', 'charlie', 'bravo'];
    const made = [];
    for (const name of names) {
      made.push(
        await scoped.projects.create({
          repositoryId: org.repository.id,
          name,
          slug: `p-${name}`,
          rootPath: '.',
        }),
      );
    }
    const odd = await scoped.projects.create({
      repositoryId: other.id,
      name: 'echo',
      slug: 'p-echo',
      rootPath: '.',
    });
    await scoped.projects.archive(made[0]?.id ?? '', at);

    const byName = await scoped.projects.listPage({ includeArchived: true }, 'name', {
      after: null,
      take: 10,
    });
    expect(byName.map((p) => p.name)).toEqual(
      ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'Notes'].sort((a, b) => (a < b ? -1 : 1)),
    );
    const live = await scoped.projects.listPage({ includeArchived: false }, 'name', {
      after: null,
      take: 10,
    });
    expect(live.some((p) => p.name === 'delta')).toBe(false);
    const filtered = await scoped.projects.listPage(
      { includeArchived: false, repositoryId: other.id },
      'name',
      { after: null, take: 10 },
    );
    expect(filtered.map((p) => p.id)).toEqual([odd.id]);
    const page2 = await scoped.projects.listPage({ includeArchived: true }, 'name', {
      after: { k: 'bravo', id: made[3]?.id ?? '' },
      take: 2,
    });
    expect(page2.map((p) => p.name)).toEqual(['charlie', 'delta']);
    const newest = await scoped.projects.listPage({ includeArchived: true }, '-createdAt', {
      after: null,
      take: 3,
    });
    expect(newest[0]?.id).toBe(odd.id);
    const next = await scoped.projects.listPage({ includeArchived: true }, '-createdAt', {
      after: { k: (newest[0]?.createdAt ?? at).toISOString(), id: newest[0]?.id ?? '' },
      take: 1,
    });
    expect(next[0]?.id).toBe(newest[1]?.id);
    expect(
      (await A.projects.listPage({ includeArchived: true }, 'name', { after: null, take: 50 })).some(
        (p) => p.organizationId !== orgA.organizationId,
      ),
    ).toBe(false);
  });

  it('reports the latest analysis of each project', async () => {
    const org = await seedGithubOrg(td.db);
    const scoped = db.forOrg(org.organizationId);
    const project = await scoped.projects.create({
      repositoryId: org.repository.id,
      name: 'Analysed',
      slug: 'analysed',
      rootPath: '.',
    });
    const empty = await scoped.projects.create({
      repositoryId: org.repository.id,
      name: 'Empty',
      slug: 'empty',
      rootPath: '.',
    });
    const snapshotId = newId();
    await td.db.repositorySnapshot.create({
      data: {
        id: snapshotId,
        organizationId: org.organizationId,
        repositoryId: org.repository.id,
        commitSha: 'a'.repeat(40),
        fileCount: 1,
        totalBytes: 1,
        treeDigest: 'b'.repeat(64),
      },
    });
    const older = newId();
    const newer = newId();
    await td.db.analysis.create({
      data: {
        id: older,
        organizationId: org.organizationId,
        projectId: project.id,
        snapshotId,
        status: 'failed',
        analyzerVersion: '1',
        createdAt: new Date('2027-01-01T00:00:00Z'),
      },
    });
    await td.db.analysis.create({
      data: {
        id: newer,
        organizationId: org.organizationId,
        projectId: project.id,
        snapshotId,
        status: 'succeeded',
        analyzerVersion: '1',
        createdAt: new Date('2027-02-01T00:00:00Z'),
        completedAt: at,
      },
    });
    expect((await scoped.projects.get(project.id))?.latestAnalysis).toEqual({
      id: newer,
      status: 'succeeded',
      completedAt: at,
    });
    expect((await scoped.projects.get(empty.id))?.latestAnalysis).toBeNull();
    const listed = await scoped.projects.listPage({ includeArchived: false }, 'name', {
      after: null,
      take: 10,
    });
    expect(listed.find((p) => p.id === project.id)?.latestAnalysis?.id).toBe(newer);
  });
});

describe('environments: counts that guard disconnect and archive', () => {
  it('counts environments that are not deleted, per repository and per project', async () => {
    const org = await seedGithubOrg(td.db);
    const scoped = db.forOrg(org.organizationId);
    expect(await scoped.environments.countNotDeletedByRepository(org.repository.id)).toBe(0);
    await seedEnvironment(td.db, org, { refType: 'branch', refName: 'main' });
    await seedEnvironment(td.db, org, { refType: 'branch', refName: 'dev', status: 'deleting' });
    await seedEnvironment(td.db, org, { refType: 'branch', refName: 'old', deletedAt: at });
    expect(await scoped.environments.countNotDeletedByRepository(org.repository.id)).toBe(2);
    expect(await scoped.environments.countNotDeletedByProject(org.projectId)).toBe(2);
    expect(await scoped.environments.countNotDeletedByProject(newId())).toBe(0);
    expect(await B.environments.countNotDeletedByRepository(org.repository.id)).toBe(0);
    expect(await B.environments.countNotDeletedByProject(org.projectId)).toBe(0);
  });
});
