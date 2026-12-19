import { newId } from '@cloudforge/core';
import type { Prisma } from '../../generated/prisma/client.js';
import type { ApprovalRow, Client } from '../../types.js';

/** Columns an approval transition may change besides `status`. */
export type ApprovalUpdate = Pick<
  Prisma.ApprovalUncheckedUpdateManyInput,
  'consumedAt' | 'consumedByOperationId' | 'revokedAt' | 'invalidatedReason'
>;

/** Fields of a new approval. The status is always `active`; `binding` is stored as JSON. */
export type NewApprovalRow = Omit<
  Prisma.ApprovalUncheckedCreateInput,
  'organizationId' | 'binding' | 'id' | 'status'
> & { id?: string; binding: unknown };

/** Approvals of one organization. Created by CF-041; `insert` was added by CF-051. */
export function approvalsRepository(c: Client, organizationId: string) {
  return {
    get(id: string): Promise<ApprovalRow | null> {
      return c.approval.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    insert(input: NewApprovalRow): Promise<ApprovalRow> {
      return c.approval.create({
        data: {
          ...input,
          id: input.id ?? newId(),
          organizationId,
          status: 'active',
          binding: input.binding as Prisma.InputJsonValue,
        },
      });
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
    /**
     * The approvals an apply operation may use: active ones of the plan, and those already consumed by
     * this operation. Oldest first, then by id.
     */
    findForApply(planId: string, operationId: string): Promise<ApprovalRow[]> {
      return c.approval.findMany({
        where: {
          organizationId,
          planId,
          OR: [{ status: 'active' }, { status: 'consumed', consumedByOperationId: operationId }],
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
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
