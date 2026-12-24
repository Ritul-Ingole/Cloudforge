import type { Prisma } from '../../generated/prisma/client.js';
import type { AiProposalStatus } from '../../generated/prisma/client.js';
import type { AiProposalRow, Client } from '../../types.js';

export type NewAiProposal = {
  id: string;
  projectId: string;
  aiRequestId: string;
  status: AiProposalStatus;
  promptSha256: string;
  proposal: unknown;
  specYaml: string | null;
  validation: unknown;
  createdByUserId: string | null;
  createdAt: Date;
  expiresAt: Date;
};

/**
 * `ai_proposals` of one organization (AI.md section 4.1). Rows are written once and read by id. The expiry is checked by
 * the caller, which owns the clock.
 */
export function aiProposalsRepository(c: Client, organizationId: string) {
  return {
    insert(row: NewAiProposal): Promise<AiProposalRow> {
      return c.aiProposal.create({
        data: {
          id: row.id,
          organizationId,
          projectId: row.projectId,
          aiRequestId: row.aiRequestId,
          status: row.status,
          promptSha256: row.promptSha256,
          proposal: row.proposal as Prisma.InputJsonValue,
          specYaml: row.specYaml,
          validation: row.validation as Prisma.InputJsonValue,
          createdByUserId: row.createdByUserId,
          createdAt: row.createdAt,
          expiresAt: row.expiresAt,
        },
      });
    },
    get(id: string): Promise<AiProposalRow | null> {
      return c.aiProposal.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
  };
}

export type AiProposalsRepository = ReturnType<typeof aiProposalsRepository>;
