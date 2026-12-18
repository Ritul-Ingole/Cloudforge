// Created by CF-030 for webhook handling; CF-031 and CF-041 extend this file, they must not recreate it.
import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, EnvironmentRow, TargetRow, SpecRow } from '../../types.js';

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

export type EnvironmentWithRefs = EnvironmentRow & {
  target: Pick<TargetRow, 'id' | 'name' | 'kind'>;
  spec: Pick<SpecRow, 'id' | 'name'>;
};

export type EnvironmentSort = '-createdAt' | 'name' | 'expiresAt';

const WITH_REFS = {
  target: { select: { id: true, name: true, kind: true } },
  spec: { select: { id: true, name: true } },
} as const;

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
    /** Fails with a unique violation when the name is taken by a non-deleted environment. */
    create(
      input: Omit<Prisma.EnvironmentUncheckedCreateInput, 'organizationId' | 'nameKey' | 'status'> & {
        id: string;
      },
    ): Promise<EnvironmentRow> {
      return c.environment.create({
        data: { ...input, organizationId, nameKey: input.name, status: 'pending' },
      });
    },
    getWithRefs(id: string): Promise<EnvironmentWithRefs | null> {
      return c.environment.findUnique({
        where: { organizationId_id: { organizationId, id } },
        include: WITH_REFS,
      });
    },
    nameTaken(name: string): Promise<boolean> {
      return c.environment.count({ where: { organizationId, nameKey: name } }).then((n) => n > 0);
    },
    /** Environments on targets of `kind` that are not deleted. */
    countActiveByTargetKind(kind: TargetRow['kind']): Promise<number> {
      return c.environment.count({
        where: { organizationId, deletedAt: null, status: { not: 'deleted' }, target: { kind } },
      });
    },
    countNotDeletedBySpec(specId: string): Promise<number> {
      return c.environment.count({ where: { organizationId, deletedAt: null, specId } });
    },
    listPage(
      filter: {
        projectId?: string;
        statuses?: EnvironmentRow['status'][];
        targetId?: string;
        namePrefix?: string;
        includeDeleted: boolean;
      },
      sort: EnvironmentSort,
      page: { after: { k: string; id: string } | null; take: number },
    ): Promise<EnvironmentWithRefs[]> {
      const { after } = page;
      const field = sort === 'name' ? 'name' : sort === 'expiresAt' ? 'expiresAt' : 'createdAt';
      const dir = sort === '-createdAt' ? 'desc' : 'asc';
      const op = dir === 'desc' ? 'lt' : 'gt';
      const keyValue = (k: string): string | Date => (field === 'name' ? k : new Date(k));
      const cursor =
        after === null
          ? {}
          : {
              OR: [
                { [field]: { [op]: keyValue(after.k) } },
                { [field]: keyValue(after.k), id: { [op]: after.id } },
              ],
            };
      return c.environment.findMany({
        where: {
          organizationId,
          ...(filter.projectId === undefined ? {} : { projectId: filter.projectId }),
          ...(filter.statuses === undefined || filter.statuses.length === 0
            ? {}
            : { status: { in: filter.statuses } }),
          ...(filter.targetId === undefined ? {} : { targetId: filter.targetId }),
          ...(filter.namePrefix === undefined ? {} : { name: { startsWith: filter.namePrefix } }),
          ...(filter.includeDeleted ? {} : { deletedAt: null }),
          ...cursor,
        },
        orderBy: [{ [field]: dir }, { id: dir }],
        include: WITH_REFS,
        take: page.take,
      });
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
