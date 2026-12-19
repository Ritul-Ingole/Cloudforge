import { newId } from '@cloudforge/core';
import type { Client, RepositorySnapshotRow } from '../../types.js';

/**
 * Tree digest of a snapshot whose files have not been fetched yet. The API creates such a row when it
 * pins an analysis to a commit; the analyze handler replaces it with the real values. Readers must treat
 * this digest as "not fetched". A failed analyze operation leaves the row as it is.
 */
export const PLACEHOLDER_TREE_DIGEST = '0'.repeat(64);

/** Repository snapshots of one organization. Every query carries `organizationId`. */
export function repositorySnapshotsRepository(c: Client, organizationId: string) {
  return {
    get(id: string): Promise<RepositorySnapshotRow | null> {
      return c.repositorySnapshot.findFirst({ where: { organizationId, id } });
    },
    findByCommit(repositoryId: string, commitSha: string): Promise<RepositorySnapshotRow | null> {
      return c.repositorySnapshot.findFirst({ where: { organizationId, repositoryId, commitSha } });
    },
    /**
     * Creates the placeholder only when no snapshot exists for (repository, commit): `ON CONFLICT DO
     * NOTHING`, so a real snapshot is never overwritten with zeros. Returns the row that exists afterwards.
     */
    async ensurePlaceholder(input: {
      repositoryId: string;
      commitSha: string;
      refType: RepositorySnapshotRow['refType'];
      refName: string | null;
    }): Promise<RepositorySnapshotRow> {
      await c.repositorySnapshot.createMany({
        data: [
          {
            id: newId(),
            organizationId,
            repositoryId: input.repositoryId,
            commitSha: input.commitSha,
            refType: input.refType,
            refName: input.refName,
            fileCount: 0,
            totalBytes: 0,
            treeDigest: PLACEHOLDER_TREE_DIGEST,
          },
        ],
        skipDuplicates: true,
      });
      const row = await c.repositorySnapshot.findFirst({
        where: { organizationId, repositoryId: input.repositoryId, commitSha: input.commitSha },
      });
      if (row === null) throw new Error('snapshot missing after insert');
      return row;
    },
    /** Writes the real values of a fetched tree into the snapshot with this id. */
    async setFetched(
      id: string,
      fields: { fileCount: number; totalBytes: number; treeDigest: string },
    ): Promise<void> {
      await c.repositorySnapshot.updateMany({ where: { organizationId, id }, data: fields });
    },
  };
}

export type RepositorySnapshotsRepository = ReturnType<typeof repositorySnapshotsRepository>;
