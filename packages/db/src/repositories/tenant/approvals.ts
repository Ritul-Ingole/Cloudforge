import type { Prisma } from '../../generated/prisma/client.js';
import type { ApprovalRow, Client } from '../../types.js';

/** Columns an approval transition may change besides `status`. */
export type ApprovalUpdate = Pick<
  Prisma.ApprovalUncheckedUpdateManyInput,
  'consumedAt' | 'consumedByOperationId' | 'revokedAt' | 'invalidatedReason'
>;

/** Approvals of one organization. Created by CF-041 with the methods the transition service needs. */
export function approvalsRepository(c: Client, organizationId: string) {
  return {
    get(id: string): Promise<ApprovalRow | null> {
      return c.approval.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    /** Locks the row until the transaction ends and returns it. */
    async lock(id: string): Promise<ApprovalRow | null> {
      const locked = await c.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM approvals
        WHERE organization_id = ${organizationId}::uuid AND id = ${id}::uuid
        FOR UPDATE`;
      if (locked.length === 0) return null;
      return c.approval.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    /** Sets the new status only while the approval still has status `from`. Returns the affected row count. */
    async updateStatus(
      id: string,
      from: ApprovalRow['status'],
      to: ApprovalRow['status'],
      data: ApprovalUpdate,
    ): Promise<number> {
      const result = await c.approval.updateMany({
        where: { organizationId, id, status: from },
        data: { ...data, status: to },
      });
      return result.count;
    },
    /** Active approvals of a plan, ordered by id. */
    listActiveByPlan(planId: string): Promise<ApprovalRow[]> {
      return c.approval.findMany({
        where: { organizationId, planId, status: 'active' },
        orderBy: { id: 'asc' },
      });
    },
  };
}

export type ApprovalsRepository = ReturnType<typeof approvalsRepository>;
