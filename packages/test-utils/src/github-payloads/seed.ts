import { newId } from '@cloudforge/core';
import type { DbClient } from '@cloudforge/db';

export type SeededGithubOrg = {
  organizationId: string;
  installationRowId: string;
  installationId: bigint;
  repository: { id: string; providerRepoId: string; fullName: string };
  projectId: string;
  targetId: string;
  specId: string;
};

let counter = 0;

/**
 * Inserts an organization with a GitHub installation, one connected repository, a project, a target
 * and a spec, which is what an environment row needs. Test data only.
 */
export async function seedGithubOrg(
  db: DbClient,
  o: { installationId?: bigint; providerRepoId?: string; fullName?: string } = {},
): Promise<SeededGithubOrg> {
  counter += 1;
  const organizationId = newId();
  const installationRowId = newId();
  const repositoryId = newId();
  const projectId = newId();
  const targetId = newId();
  const specId = newId();
  const installationId = o.installationId ?? BigInt(7_000_000 + counter);
  const providerRepoId = o.providerRepoId ?? String(5_000 + counter);
  const fullName = o.fullName ?? `octo-org/repo-${providerRepoId}`;
  const suffix = organizationId.slice(-12);

  await db.organization.create({ data: { id: organizationId, slug: `org-${suffix}`, name: 'Webhook Org' } });
  await db.githubInstallation.create({
    data: {
      id: installationRowId,
      organizationId,
      installationId,
      accountLogin: 'octo-org',
      accountType: 'Organization',
      repositorySelection: 'selected',
      permissions: { contents: 'read' },
    },
  });
  await db.repository.create({
    data: {
      id: repositoryId,
      organizationId,
      provider: 'github',
      githubInstallationId: installationRowId,
      providerRepoId,
      fullName,
      defaultBranch: 'main',
    },
  });
  await db.project.create({
    data: { id: projectId, organizationId, repositoryId, name: 'Notes', slug: `notes-${suffix}` },
  });
  await db.deploymentTarget.create({
    data: { id: targetId, organizationId, name: 'sim', kind: 'simulated', config: {} },
  });
  await db.environmentSpecRecord.create({
    data: { id: specId, organizationId, projectId, name: 'notes' },
  });
  return {
    organizationId,
    installationRowId,
    installationId,
    repository: { id: repositoryId, providerRepoId, fullName },
    projectId,
    targetId,
    specId,
  };
}

/** Inserts an environment row for a seeded organization. */
export async function seedEnvironment(
  db: DbClient,
  org: Pick<SeededGithubOrg, 'organizationId' | 'projectId' | 'targetId' | 'specId'>,
  o: {
    refType: 'branch' | 'pull_request';
    refName: string;
    pullRequestNumber?: number;
    latestCommitSha?: string | null;
    currentCommitSha?: string | null;
    status?: 'pending' | 'ready' | 'deleting';
    deletedAt?: Date | null;
  },
): Promise<{ id: string }> {
  const id = newId();
  await db.environment.create({
    data: {
      id,
      organizationId: org.organizationId,
      projectId: org.projectId,
      targetId: org.targetId,
      specId: org.specId,
      name: `env-${id.slice(-8)}`,
      nameKey: `env-${id.slice(-8)}`,
      status: o.status ?? 'ready',
      refType: o.refType,
      refName: o.refName,
      pullRequestNumber: o.pullRequestNumber ?? null,
      latestCommitSha: o.latestCommitSha ?? null,
      currentCommitSha: o.currentCommitSha ?? null,
      ttlHours: 24,
      expiresAt: new Date('2099-01-01T00:00:00Z'),
      deletedAt: o.deletedAt ?? null,
    },
  });
  return { id };
}
