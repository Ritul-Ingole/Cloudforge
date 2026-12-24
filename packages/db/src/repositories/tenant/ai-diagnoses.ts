import type { Prisma } from '../../generated/prisma/client.js';
import type { AiDiagnosisRow, Client } from '../../types.js';

export type NewAiDiagnosis = {
  id: string;
  operationId: string;
  aiRequestId: string;
  report: unknown;
  createdByUserId: string | null;
  createdAt: Date;
  expiresAt: Date;
};

/**
 * `ai_diagnoses` of one organization (AI.md section 5). Rows are written once. The list skips rows that expired at
 * `now`; the caller owns the clock.
 */
export function aiDiagnosesRepository(c: Client, organizationId: string) {
  return {
    insert(row: NewAiDiagnosis): Promise<AiDiagnosisRow> {
      return c.aiDiagnosis.create({
        data: {
          id: row.id,
          organizationId,
          operationId: row.operationId,
          aiRequestId: row.aiRequestId,
          report: row.report as Prisma.InputJsonValue,
          createdByUserId: row.createdByUserId,
          createdAt: row.createdAt,
          expiresAt: row.expiresAt,
        },
      });
    },
    /** Newest first, at most `take`, without the diagnoses that expired at `now`. */
    listByOperation(operationId: string, now: Date, take: number): Promise<AiDiagnosisRow[]> {
      return c.aiDiagnosis.findMany({
        where: { organizationId, operationId, expiresAt: { gt: now } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take,
      });
    },
  };
}

export type AiDiagnosesRepository = ReturnType<typeof aiDiagnosesRepository>;
