import { newId } from '@cloudforge/core';
import type { Prisma } from '../../generated/prisma/client.js';
import type { ArtifactRow, Client } from '../../types.js';

/** Artifacts of one organization (images and saved plans). Every query carries `organizationId`. */
export function artifactsRepository(c: Client, organizationId: string) {
  return {
    /** A live (not deleted) artifact with this build key. */
    getByBuildKey(buildKey: string): Promise<ArtifactRow | null> {
      return c.artifact.findFirst({ where: { organizationId, buildKey, deletedAt: null } });
    },
    /**
     * Stores an image by build key: updates the row when one exists, else inserts it. Two concurrent calls
     * leave one row (the unique key makes the second insert a no-op).
     */
    async upsertImage(input: {
      buildKey: string;
      uri: string;
      digest: string;
      environmentId: string;
      planId: string;
      metadata: Record<string, string | number | boolean | null>;
    }): Promise<ArtifactRow> {
      const { buildKey, ...fields } = input;
      const data = { ...fields, metadata: fields.metadata as Prisma.InputJsonValue };
      const updated = await c.artifact.updateMany({
        where: { organizationId, buildKey },
        data: { ...data, deletedAt: null },
      });
      if (updated.count === 0) {
        await c.artifact.createMany({
          data: [{ id: newId(), organizationId, kind: 'container_image', buildKey, ...data }],
          skipDuplicates: true,
        });
      }
      const row = await c.artifact.findFirst({ where: { organizationId, buildKey } });
      if (row === null) throw new Error('artifact missing after upsert');
      return row;
    },
  };
}

export type ArtifactsRepository = ReturnType<typeof artifactsRepository>;
