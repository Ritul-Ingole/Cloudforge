import { newId } from '@cloudforge/core';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, OperationRow } from '../../types.js';

/** Fields of a new operation. `status` is always `queued`. */
export type NewOperationRow = {
  id?: string;
  type: OperationRow['type'];
  environmentId: string | null;
  projectId: string | null;
  planId: string | null;
  /** The analysis an `analyze` operation runs for. */
  analysisId?: string | null;
  requestedBy: string;
  reason: string | null;
  maxAttempts: number;
  correlationId: string;
  result?: unknown;
};

export type OperationFilter = {
  environmentId?: string;
  projectId?: string;
  type?: OperationRow['type'];
  status?: OperationRow['status'][];
};

/** Columns an operation transition may change besides `status`. `result` is stored as JSON. */
export type OperationUpdate = Omit<
  Prisma.OperationUncheckedUpdateManyInput,
  'id' | 'organizationId' | 'status' | 'result'
> & { result?: unknown };

/** Operations of one organization. Created by CF-041 with the methods the transition service needs. */
export function operationsRepository(c: Client, organizationId: string) {
  return {
    get(id: string): Promise<OperationRow | null> {
      return c.operation.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    /** Locks the row until the transaction ends and returns it. */
    async lock(id: string): Promise<OperationRow | null> {
      const locked = await c.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM operations
        WHERE organization_id = ${organizationId}::uuid AND id = ${id}::uuid
        FOR UPDATE`;
      if (locked.length === 0) return null;
      return c.operation.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    insertQueued(input: NewOperationRow): Promise<OperationRow> {
      const { result, ...rest } = input;
      return c.operation.create({
        data: {
          ...rest,
          id: input.id ?? newId(),
          organizationId,
          status: 'queued',
          ...(result === undefined ? {} : { result: result as Prisma.InputJsonValue }),
        },
      });
    },
    /** Newest first. */
    list(
      filter: OperationFilter,
      page: { after: { k: string; id: string } | null; take: number },
    ): Promise<OperationRow[]> {
      const { after } = page;
      return c.operation.findMany({
        where: {
          organizationId,
          ...(filter.environmentId === undefined ? {} : { environmentId: filter.environmentId }),
          ...(filter.projectId === undefined ? {} : { projectId: filter.projectId }),
          ...(filter.type === undefined ? {} : { type: filter.type }),
          ...(filter.status === undefined || filter.status.length === 0
            ? {}
            : { status: { in: filter.status } }),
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
    /** How many operations of `type` the environment has with `status` (every query carries the organization). */
    countByEnvironment(
      environmentId: string,
      type: OperationRow['type'],
      status: OperationRow['status'],
    ): Promise<number> {
      return c.operation.count({ where: { organizationId, environmentId, type, status } });
    },
    /** Sets the new status only while the operation still has status `from`. Returns the affected row count. */
    async updateStatus(
      id: string,
      from: OperationRow['status'],
      to: OperationRow['status'],
      data: OperationUpdate,
    ): Promise<number> {
      const { result, ...rest } = data;
      const result_ = await c.operation.updateMany({
        where: { organizationId, id, status: from },
        data: {
          ...rest,
          status: to,
          ...(result === undefined ? {} : { result: result as Prisma.InputJsonValue }),
        },
      });
      return result_.count;
    },
  };
}

export type OperationsRepository = ReturnType<typeof operationsRepository>;
