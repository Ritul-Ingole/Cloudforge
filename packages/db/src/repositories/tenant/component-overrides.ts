import { newId } from '@cloudforge/core';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, ComponentOverridesRow } from '../../types.js';

/** Component overrides of one organization of one organization. Created by CF-042; CF-048 adds the writers. */
export function componentOverridesRepository(c: Client, organizationId: string) {
  return {
    getByProject(projectId: string): Promise<ComponentOverridesRow | null> {
      return c.componentOverrides.findFirst({ where: { organizationId, projectId } });
    },
    /** Creates version 1. Returns false when a row exists already (the unique key on the project). */
    async insert(projectId: string, overrides: unknown, userId: string | null): Promise<boolean> {
      const r = await c.componentOverrides.createMany({
        data: [
          {
            id: newId(),
            organizationId,
            projectId,
            version: 1,
            overrides: overrides as Prisma.InputJsonValue,
            updatedByUserId: userId,
          },
        ],
        skipDuplicates: true,
      });
      return r.count === 1;
    },
    /** Writes version + 1 only while the stored version is `expected`. Returns false on a mismatch. */
    async updateIfVersion(
      projectId: string,
      expected: number,
      overrides: unknown,
      userId: string | null,
    ): Promise<boolean> {
      const r = await c.componentOverrides.updateMany({
        where: { organizationId, projectId, version: expected },
        data: {
          version: expected + 1,
          overrides: overrides as Prisma.InputJsonValue,
          updatedByUserId: userId,
        },
      });
      return r.count === 1;
    },
  };
}

export type ComponentOverridesRepository = ReturnType<typeof componentOverridesRepository>;
