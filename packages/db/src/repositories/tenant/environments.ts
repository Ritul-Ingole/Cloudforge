// Created by CF-030 for webhook handling; CF-031 and CF-041 extend this file, they must not recreate it.
import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, EnvironmentRow } from '../../types.js';

/** What webhook handling needs to know about an environment. */
export type EnvironmentCommitRef = {
  id: string;
  latestCommitSha: string | null;
  currentCommitSha: string | null;
};

/** Conditions a status or mutex update can require, besides the organization and id. */
export type EnvironmentCondition = {
  version?: number;
  activeOperationId?: string | null;
  openPlanId?: string | null;
};

/** Columns the transition service may change. Status, mutex columns and `version` are set by `updateIf` callers. */
export type EnvironmentUpdate = Omit<
  Prisma.EnvironmentUncheckedUpdateManyInput,
  'id' | 'organizationId' | 'version'
>;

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
    get(id: string): Promise<EnvironmentRow | null> {
      return c.environment.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    /** Locks the row until the transaction ends and returns it. Null when it is not in this organization. */
    async lock(id: string): Promise<EnvironmentRow | null> {
      const locked = await c.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM environments
        WHERE organization_id = ${organizationId}::uuid AND id = ${id}::uuid
        FOR UPDATE`;
      if (locked.length === 0) return null;
      return c.environment.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    /**
     * One conditional UPDATE that also increments `version`. Returns the affected row count (0 when a
     * condition no longer holds).
     */
    async updateIf(id: string, when: EnvironmentCondition, data: EnvironmentUpdate): Promise<number> {
      const result = await c.environment.updateMany({
        where: { organizationId, id, ...when },
        data: { ...data, version: { increment: 1 } },
      });
      return result.count;
    },
    /** Resources that still exist or may exist (`present` or `unknown`). */
    countLiveResources(environmentId: string): Promise<number> {
      return c.resource.count({
        where: { organizationId, environmentId, status: { in: ['present', 'unknown'] } },
      });
    },
  };
}

export type EnvironmentsRepository = ReturnType<typeof environmentsRepository>;
