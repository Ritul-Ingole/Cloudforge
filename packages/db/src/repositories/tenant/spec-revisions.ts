import { newId } from '@cloudforge/core';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, SpecRevisionRow } from '../../types.js';

export type NewSpecRevision = {
  specId: string;
  revision: number;
  source: SpecRevisionRow['source'];
  contentYaml: string;
  normalized: unknown;
  specDigest: string;
  schemaVersion: string;
  aiProposalId?: string | null;
  createdByUserId: string | null;
  createdByApiKeyId: string | null;
};

/** Immutable spec revisions of one organization. Created by CF-042. */
export function specRevisionsRepository(c: Client, organizationId: string) {
  return {
    insert(input: NewSpecRevision): Promise<SpecRevisionRow> {
      return c.specRevision.create({
        data: {
          ...input,
          id: newId(),
          organizationId,
          normalized: input.normalized as Prisma.InputJsonValue,
        },
      });
    },
    get(id: string): Promise<SpecRevisionRow | null> {
      return c.specRevision.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    getByRevision(specId: string, revision: number): Promise<SpecRevisionRow | null> {
      return c.specRevision.findFirst({ where: { organizationId, specId, revision } });
    },
    latest(specId: string): Promise<SpecRevisionRow | null> {
      return c.specRevision.findFirst({ where: { organizationId, specId }, orderBy: { revision: 'desc' } });
    },
    /** Highest revision first; `after` is the last revision number of the previous page. */
    listPage(specId: string, page: { after: number | null; take: number }): Promise<SpecRevisionRow[]> {
      return c.specRevision.findMany({
        where: { organizationId, specId, ...(page.after === null ? {} : { revision: { lt: page.after } }) },
        orderBy: { revision: 'desc' },
        take: page.take,
      });
    },
  };
}

export type SpecRevisionsRepository = ReturnType<typeof specRevisionsRepository>;
