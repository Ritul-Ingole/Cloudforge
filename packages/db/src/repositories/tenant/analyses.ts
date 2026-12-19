import type { Prisma } from '../../generated/prisma/client.js';
import type { AnalysisRow, Client, RepositorySnapshotRow } from '../../types.js';

export type AnalysisWithSnapshot = AnalysisRow & { snapshot: RepositorySnapshotRow };

/** Analyses of one organization. Created by CF-042; CF-048 adds create, list and the status writers. */
export function analysesRepository(c: Client, organizationId: string) {
  return {
    get(id: string): Promise<AnalysisRow | null> {
      return c.analysis.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    getWithSnapshot(id: string): Promise<AnalysisWithSnapshot | null> {
      return c.analysis.findFirst({ where: { organizationId, id }, include: { snapshot: true } });
    },
    create(input: {
      id: string;
      projectId: string;
      snapshotId: string;
      analyzerVersion: string;
    }): Promise<AnalysisRow> {
      return c.analysis.create({ data: { ...input, organizationId, status: 'queued' } });
    },
    async setOperation(id: string, operationId: string): Promise<void> {
      await c.analysis.updateMany({ where: { organizationId, id }, data: { operationId } });
    },
    /** Newest first; ties break by id in the same direction. */
    listPage(
      projectId: string,
      after: { k: string; id: string } | null,
      take: number,
    ): Promise<AnalysisWithSnapshot[]> {
      return c.analysis.findMany({
        where: {
          organizationId,
          projectId,
          ...(after === null
            ? {}
            : {
                OR: [
                  { createdAt: { lt: new Date(after.k) } },
                  { createdAt: new Date(after.k), id: { lt: after.id } },
                ],
              }),
        },
        include: { snapshot: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take,
      });
    },
    /** `queued` to `running` at the first phase. Returns the affected row count (0 when not queued). */
    async markRunning(id: string): Promise<number> {
      const r = await c.analysis.updateMany({
        where: { organizationId, id, status: 'queued' },
        data: { status: 'running' },
      });
      return r.count;
    },
    /** Stores the result, only while the analysis is `running`. Returns the affected row count. */
    async complete(
      id: string,
      fields: {
        status: 'succeeded' | 'unsupported';
        result: unknown;
        resultDigest: string;
        analyzerVersion: string;
        completedAt: Date;
      },
    ): Promise<number> {
      const r = await c.analysis.updateMany({
        where: { organizationId, id, status: 'running' },
        data: { ...fields, result: fields.result as Prisma.InputJsonValue },
      });
      return r.count;
    },
    /** Fails an analysis that is still `queued` or `running`. Returns the affected row count (0 when already final). */
    async failIfOpen(id: string, errorCode: string, completedAt: Date): Promise<number> {
      const r = await c.analysis.updateMany({
        where: { organizationId, id, status: { in: ['queued', 'running'] } },
        data: { status: 'failed', errorCode, completedAt },
      });
      return r.count;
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
