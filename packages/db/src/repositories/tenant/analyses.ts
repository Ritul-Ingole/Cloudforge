import type { AnalysisRow, Client } from '../../types.js';

/** Analyses of one organization (read side). Created by CF-042. */
export function analysesRepository(c: Client, organizationId: string) {
  return {
    get(id: string): Promise<AnalysisRow | null> {
      return c.analysis.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    /**
     * Sets the analysis status and the error code and completion time that go with it. The pack has no
     * analysis transition table; the operation service uses this for cancel (`failed`, `CANCELLED`) and
     * retry (back to `queued`, both fields cleared).
     */
    async setStatus(
      id: string,
      status: AnalysisRow['status'],
      fields: { errorCode: string | null; completedAt: Date | null; operationId?: string },
    ): Promise<void> {
      await c.analysis.updateMany({
        where: { organizationId, id },
        data: {
          status,
          errorCode: fields.errorCode,
          completedAt: fields.completedAt,
          ...(fields.operationId === undefined ? {} : { operationId: fields.operationId }),
        },
      });
    },
  };
}

export type AnalysesRepository = ReturnType<typeof analysesRepository>;
