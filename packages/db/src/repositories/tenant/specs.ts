import { newId } from '@cloudforge/core';
import type { Client, SpecRow } from '../../types.js';

/** Environment specs (the named, versioned documents) of one organization. Created by CF-042. */
export function specsRepository(c: Client, organizationId: string) {
  return {
    create(input: { projectId: string; name: string; createdByUserId: string | null }): Promise<SpecRow> {
      return c.environmentSpecRecord.create({ data: { id: newId(), organizationId, ...input } });
    },
    get(id: string): Promise<SpecRow | null> {
      return c.environmentSpecRecord.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    getByName(projectId: string, name: string): Promise<SpecRow | null> {
      return c.environmentSpecRecord.findFirst({ where: { organizationId, projectId, name } });
    },
    /** Locks the row until the transaction ends and returns it. */
    async lock(id: string): Promise<SpecRow | null> {
      const locked = await c.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM environment_specs
        WHERE organization_id = ${organizationId}::uuid AND id = ${id}::uuid
        FOR UPDATE`;
      if (locked.length === 0) return null;
      return c.environmentSpecRecord.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    /** Newest first. */
    listPage(
      projectId: string,
      includeArchived: boolean,
      page: { after: { k: string; id: string } | null; take: number },
    ): Promise<SpecRow[]> {
      const { after } = page;
      return c.environmentSpecRecord.findMany({
        where: {
          organizationId,
          projectId,
          ...(includeArchived ? {} : { archivedAt: null }),
          ...(after === null
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(after.k) } },
                  { createdAt: new Date(after.k), id: { lt: after.id } },
                ],
              }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: page.take,
      });
    },
    /** Raises `latest_revision` by one only while it still equals `expected`. Returns the affected row count. */
    async bumpRevision(id: string, expected: number): Promise<number> {
      const result = await c.environmentSpecRecord.updateMany({
        where: { organizationId, id, latestRevision: expected },
        data: { latestRevision: expected + 1 },
      });
      return result.count;
    },
    /** Archives a spec that is not archived yet. Returns false when nothing changed. */
    async archive(id: string, at: Date): Promise<boolean> {
      const result = await c.environmentSpecRecord.updateMany({
        where: { organizationId, id, archivedAt: null },
        data: { archivedAt: at },
      });
      return result.count === 1;
    },
  };
}

export type SpecsRepository = ReturnType<typeof specsRepository>;
