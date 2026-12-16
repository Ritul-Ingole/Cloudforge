// Created by CF-031 for repository and project APIs; later tasks extend this file, they must not recreate it.
import { newId } from '@cloudforge/core';
import type { Client, ProjectRow } from '../../types.js';

export type ProjectWithAnalysis = ProjectRow & {
  latestAnalysis: { id: string; status: string; completedAt: Date | null } | null;
};

export type ProjectSort = 'name' | '-createdAt';

/** Projects of one organization. Every query carries `organizationId`. */
export function projectsRepository(c: Client, organizationId: string) {
  async function withAnalysis(rows: ProjectRow[]): Promise<ProjectWithAnalysis[]> {
    if (rows.length === 0) return [];
    const analyses = await c.analysis.findMany({
      where: { organizationId, projectId: { in: rows.map((r) => r.id) } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      distinct: ['projectId'],
      select: { id: true, projectId: true, status: true, completedAt: true },
    });
    const byProject = new Map(analyses.map((a) => [a.projectId, a]));
    return rows.map((row) => {
      const a = byProject.get(row.id);
      return {
        ...row,
        latestAnalysis: a === undefined ? null : { id: a.id, status: a.status, completedAt: a.completedAt },
      };
    });
  }

  return {
    async create(input: {
      repositoryId: string;
      name: string;
      slug: string;
      rootPath: string;
      createdByUserId?: string | null;
    }): Promise<ProjectWithAnalysis> {
      const row = await c.project.create({
        data: {
          id: newId(),
          organizationId,
          repositoryId: input.repositoryId,
          name: input.name,
          slug: input.slug,
          rootPath: input.rootPath,
          createdByUserId: input.createdByUserId ?? null,
        },
      });
      return { ...row, latestAnalysis: null };
    },
    async get(id: string): Promise<ProjectWithAnalysis | null> {
      const row = await c.project.findFirst({ where: { organizationId, id } });
      return row === null ? null : ((await withAnalysis([row]))[0] ?? null);
    },
    getBySlug(slug: string): Promise<ProjectRow | null> {
      return c.project.findFirst({ where: { organizationId, slug } });
    },
    /** One page, `take` rows after the cursor position. Ties break by id in the same direction. */
    async listPage(
      filter: { repositoryId?: string; includeArchived: boolean },
      sort: ProjectSort,
      page: { after: { k: string; id: string } | null; take: number },
    ): Promise<ProjectWithAnalysis[]> {
      const { after } = page;
      const byName = sort === 'name';
      const cursor =
        after === null
          ? {}
          : byName
            ? { OR: [{ name: { gt: after.k } }, { name: after.k, id: { gt: after.id } }] }
            : {
                OR: [
                  { createdAt: { lt: new Date(after.k) } },
                  { createdAt: new Date(after.k), id: { lt: after.id } },
                ],
              };
      const rows = await c.project.findMany({
        where: {
          organizationId,
          ...(filter.repositoryId === undefined ? {} : { repositoryId: filter.repositoryId }),
          ...(filter.includeArchived ? {} : { archivedAt: null }),
          ...cursor,
        },
        orderBy: byName ? [{ name: 'asc' }, { id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'desc' }],
        take: page.take,
      });
      return withAnalysis(rows);
    },
    async rename(id: string, name: string): Promise<boolean> {
      const result = await c.project.updateMany({ where: { organizationId, id }, data: { name } });
      return result.count === 1;
    },
    /** Archives a project that is not archived yet. Returns false when nothing changed. */
    async archive(id: string, at: Date): Promise<boolean> {
      const result = await c.project.updateMany({
        where: { organizationId, id, archivedAt: null },
        data: { archivedAt: at },
      });
      return result.count === 1;
    },
  };
}

export type ProjectsRepository = ReturnType<typeof projectsRepository>;
