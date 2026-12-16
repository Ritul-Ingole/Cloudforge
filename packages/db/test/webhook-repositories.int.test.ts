import { afterAll, describe, expect, it } from 'vitest';
import { createDb } from '../src/index.js';
import { createTestDatabase, seedEnvironment, seedGithubOrg } from './helpers/test-db.js';

const td = await createTestDatabase();
const db = createDb({ url: td.url, poolSize: 2 });

afterAll(async () => {
  await db.close();
  await td.drop();
});

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const at = new Date('2027-02-01T10:00:00Z');

// Two organizations whose repositories and environments look identical (same PR number and branch).
const orgA = await seedGithubOrg(td.db, { providerRepoId: '111' });
const orgB = await seedGithubOrg(td.db, { providerRepoId: '111' });
const prA = await seedEnvironment(td.db, orgA, {
  refType: 'pull_request',
  refName: 'pr-7',
  pullRequestNumber: 7,
});
const prB = await seedEnvironment(td.db, orgB, {
  refType: 'pull_request',
  refName: 'pr-7',
  pullRequestNumber: 7,
});
const branchA = await seedEnvironment(td.db, orgA, {
  refType: 'branch',
  refName: 'main',
  latestCommitSha: SHA_A,
});
await seedEnvironment(td.db, orgA, {
  refType: 'pull_request',
  refName: 'pr-8',
  pullRequestNumber: 8,
  deletedAt: at,
});
await seedEnvironment(td.db, orgA, {
  refType: 'pull_request',
  refName: 'pr-9',
  pullRequestNumber: 9,
  status: 'deleting',
});
const A = db.forOrg(orgA.organizationId);
const B = db.forOrg(orgB.organizationId);

describe('githubInstallations.markDeleted and setSuspended', () => {
  it('sets and clears the suspension, and reports unknown installations', async () => {
    expect(await db.global.githubInstallations.setSuspended(orgA.installationId, at)).toBe(true);
    expect(
      (await db.global.githubInstallations.findByInstallationId(orgA.installationId))?.suspendedAt,
    ).toEqual(at);
    expect(await db.global.githubInstallations.setSuspended(orgA.installationId, null)).toBe(true);
    expect(
      (await db.global.githubInstallations.findByInstallationId(orgA.installationId))?.suspendedAt,
    ).toBeNull();
    expect(await db.global.githubInstallations.setSuspended(1n, at)).toBe(false);
  });

  it('deletes once, leaves other installations alone, and refuses further changes', async () => {
    expect(await db.global.githubInstallations.markDeleted(orgB.installationId, at)).toBe(true);
    expect(
      (await db.global.githubInstallations.findByInstallationId(orgB.installationId))?.deletedAt,
    ).toEqual(at);
    expect(await db.global.githubInstallations.markDeleted(orgB.installationId, at)).toBe(false);
    expect(await db.global.githubInstallations.setSuspended(orgB.installationId, at)).toBe(false);
    expect(
      (await db.global.githubInstallations.findByInstallationId(orgA.installationId))?.deletedAt,
    ).toBeNull();
  });
});

describe('environments (tenant scoped)', () => {
  it('finds live pull request environments of this organization only', async () => {
    expect((await A.environments.findLiveByPullRequest(orgA.repository.id, 7)).map((e) => e.id)).toEqual([
      prA.id,
    ]);
    expect((await B.environments.findLiveByPullRequest(orgB.repository.id, 7)).map((e) => e.id)).toEqual([
      prB.id,
    ]);
    // Another organization's repository id yields nothing, even with a matching PR number.
    expect(await A.environments.findLiveByPullRequest(orgB.repository.id, 7)).toEqual([]);
    expect(await B.environments.findLiveByPullRequest(orgA.repository.id, 7)).toEqual([]);
  });

  it('skips deleted environments and environments already being deleted', async () => {
    expect(await A.environments.findLiveByPullRequest(orgA.repository.id, 8)).toEqual([]);
    expect(await A.environments.findLiveByPullRequest(orgA.repository.id, 9)).toEqual([]);
  });

  it('finds branch environments by name and ignores the ref type', async () => {
    expect(await A.environments.findLiveByBranch(orgA.repository.id, 'main')).toEqual([
      { id: branchA.id, latestCommitSha: SHA_A, currentCommitSha: null },
    ]);
    expect(await A.environments.findLiveByBranch(orgA.repository.id, 'pr-7')).toEqual([]);
    expect(await A.environments.findLiveByBranch(orgA.repository.id, 'dev')).toEqual([]);
    expect(await B.environments.findLiveByBranch(orgB.repository.id, 'main')).toEqual([]);
  });

  it('setLatestCommit updates only an environment of this organization', async () => {
    expect(await B.environments.setLatestCommit(branchA.id, SHA_B)).toBe(false);
    expect((await td.db.environment.findUniqueOrThrow({ where: { id: branchA.id } })).latestCommitSha).toBe(
      SHA_A,
    );
    expect(await A.environments.setLatestCommit(branchA.id, SHA_B)).toBe(true);
    expect((await td.db.environment.findUniqueOrThrow({ where: { id: branchA.id } })).latestCommitSha).toBe(
      SHA_B,
    );
  });
});

describe('repositories (tenant scoped)', () => {
  it('finds a connected GitHub repository of the installation, and not another organization’s', async () => {
    expect((await A.repositories.findConnectedGithub(orgA.installationRowId, '111'))?.id).toBe(
      orgA.repository.id,
    );
    expect(await A.repositories.findConnectedGithub(orgA.installationRowId, '999')).toBeNull();
    expect(await A.repositories.findConnectedGithub(orgB.installationRowId, '111')).toBeNull();
    expect(await B.repositories.findConnectedGithub(orgA.installationRowId, '111')).toBeNull();
  });

  it('disconnects named repositories only for this organization and installation', async () => {
    expect(await B.repositories.disconnectByProviderRepoIds(orgA.installationRowId, ['111'], at)).toBe(0);
    expect(await A.repositories.disconnectByProviderRepoIds(orgA.installationRowId, ['999'], at)).toBe(0);
    expect(await A.repositories.disconnectByProviderRepoIds(orgA.installationRowId, ['111'], at)).toBe(1);
    expect(
      (await td.db.repository.findUniqueOrThrow({ where: { id: orgA.repository.id } })).disconnectedAt,
    ).toEqual(at);
    expect(
      (await td.db.repository.findUniqueOrThrow({ where: { id: orgB.repository.id } })).disconnectedAt,
    ).toBeNull();
    expect(await A.repositories.findConnectedGithub(orgA.installationRowId, '111')).toBeNull();
    // Already disconnected: nothing more to change.
    expect(await A.repositories.disconnectByProviderRepoIds(orgA.installationRowId, ['111'], at)).toBe(0);
  });

  it('disconnects every repository of an installation', async () => {
    expect(await A.repositories.disconnectByInstallation(orgB.installationRowId, at)).toBe(0);
    expect(await B.repositories.disconnectByInstallation(orgB.installationRowId, at)).toBe(1);
    expect(await B.repositories.disconnectByInstallation(orgB.installationRowId, at)).toBe(0);
    expect(
      (await td.db.repository.findUniqueOrThrow({ where: { id: orgB.repository.id } })).disconnectedAt,
    ).toEqual(at);
  });
});

describe('inboundWebhooks.reclaimFailed', () => {
  const digest = 'd'.repeat(64);
  const make = (deliveryId: string, status: 'failed' | 'processed') =>
    db.global.inboundWebhooks.create({
      provider: 'github',
      deliveryId,
      event: 'push',
      action: null,
      status,
      payloadDigest: digest,
      errorCode: status === 'failed' ? 'processing_error' : null,
      processedAt: at,
    });
  const data = {
    event: 'pull_request',
    action: 'opened',
    organizationId: orgA.organizationId,
    payloadDigest: 'e'.repeat(64),
  };

  it('takes a failed delivery back and clears the error', async () => {
    const row = await make('reclaim-1', 'failed');
    expect(await db.global.inboundWebhooks.reclaimFailed(row.id, data)).toBe(true);
    expect(await db.global.inboundWebhooks.findByDelivery('github', 'reclaim-1')).toMatchObject({
      status: 'received',
      errorCode: null,
      processedAt: null,
      event: 'pull_request',
      action: 'opened',
      organizationId: orgA.organizationId,
      payloadDigest: 'e'.repeat(64),
    });
  });

  it('refuses a delivery that is not failed, and a second claim of the same one', async () => {
    const done = await make('reclaim-2', 'processed');
    expect(await db.global.inboundWebhooks.reclaimFailed(done.id, data)).toBe(false);
    const row = await make('reclaim-3', 'failed');
    expect(await db.global.inboundWebhooks.reclaimFailed(row.id, data)).toBe(true);
    expect(await db.global.inboundWebhooks.reclaimFailed(row.id, data)).toBe(false);
  });
});

describe('inboundWebhooks.markStatus organization', () => {
  it('sets the organization when given and keeps it when not', async () => {
    const row = await db.global.inboundWebhooks.create({
      provider: 'github',
      deliveryId: 'mark-org-1',
      event: 'push',
      action: null,
      status: 'received',
      payloadDigest: 'c'.repeat(64),
    });
    const withOrg = await db.global.inboundWebhooks.markStatus(
      row.id,
      'processed',
      at,
      undefined,
      orgA.organizationId,
    );
    expect(withOrg).toMatchObject({ status: 'processed', organizationId: orgA.organizationId });
    const without = await db.global.inboundWebhooks.markStatus(row.id, 'ignored', at, undefined, null);
    expect(without).toMatchObject({ status: 'ignored', organizationId: orgA.organizationId });
  });
});
