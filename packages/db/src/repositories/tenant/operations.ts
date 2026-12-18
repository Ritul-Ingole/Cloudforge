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
  requestedBy: string;
  reason: string | null;
  maxAttempts: number;
  correlationId: string;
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
      return c.operation.create({
        data: { ...input, id: input.id ?? newId(), organizationId, status: 'queued' },
      });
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
