import type { AnalysisRow, Client } from '../../types.js';

/** Analyses of one organization (read side). Created by CF-042. */
export function analysesRepository(c: Client, organizationId: string) {
  return {
    get(id: string): Promise<AnalysisRow | null> {
      return c.analysis.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
  };
}

export type AnalysesRepository = ReturnType<typeof analysesRepository>;
