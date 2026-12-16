// Created by CF-030 for webhook handling; CF-031 and CF-041 extend this file, they must not recreate it.
import type { Client } from '../../types.js';

/** What webhook handling needs to know about an environment. */
export type EnvironmentCommitRef = {
  id: string;
  latestCommitSha: string | null;
  currentCommitSha: string | null;
};

const COMMIT_REF = { id: true, latestCommitSha: true, currentCommitSha: true } as const;

/**
 * Environments of one organization. Only the methods webhook handling needs exist so far. Every
 * query carries `organizationId`. "Live" means not deleted and not already being deleted.
 */
export function environmentsRepository(c: Client, organizationId: string) {
  const live = { organizationId, deletedAt: null, status: { not: 'deleting' as const } };
  return {
    findLiveByPullRequest(repositoryId: string, pullRequestNumber: number): Promise<EnvironmentCommitRef[]> {
      return c.environment.findMany({
        where: { ...live, refType: 'pull_request', pullRequestNumber, project: { repositoryId } },
        select: COMMIT_REF,
        orderBy: { id: 'asc' },
      });
    },
    findLiveByBranch(repositoryId: string, refName: string): Promise<EnvironmentCommitRef[]> {
      return c.environment.findMany({
        where: { ...live, refType: 'branch', refName, project: { repositoryId } },
        select: COMMIT_REF,
        orderBy: { id: 'asc' },
      });
    },
    /** Environments of a repository that are not deleted (a deleting one still exists). */
    countNotDeletedByRepository(repositoryId: string): Promise<number> {
      return c.environment.count({ where: { organizationId, deletedAt: null, project: { repositoryId } } });
    },
    countNotDeletedByProject(projectId: string): Promise<number> {
      return c.environment.count({ where: { organizationId, deletedAt: null, projectId } });
    },
    /** Sets `latestCommitSha`. Returns false when the environment is not in this organization. */
    async setLatestCommit(id: string, commitSha: string): Promise<boolean> {
      const result = await c.environment.updateMany({
        where: { organizationId, id },
        data: { latestCommitSha: commitSha },
      });
      return result.count === 1;
    },
  };
}

export type EnvironmentsRepository = ReturnType<typeof environmentsRepository>;
