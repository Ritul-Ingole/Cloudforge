import type { Prisma } from '../../generated/prisma/client.js';
import { newId } from '@cloudforge/core';
import type { Client, ExecutionPlanRow, PlanRow } from '../../types.js';

/** Columns a plan transition may change besides `status`. */
export type PlanUpdate = Pick<
  Prisma.PlanUncheckedUpdateManyInput,
  'statusReason' | 'executionPlanId' | 'supersededByPlanId'
>;

/** Fields of a new plan. `document` is stored as JSON. */
export type NewPlanRow = Omit<
  Prisma.PlanUncheckedCreateInput,
  'organizationId' | 'document' | 'id' | 'executionPlanId' | 'supersededByPlanId'
> & { id?: string; document: unknown };

/** Plans of one organization. Created by CF-041 with the methods the transition service needs. */
export function plansRepository(c: Client, organizationId: string) {
  return {
    get(id: string): Promise<PlanRow | null> {
      return c.plan.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    insert(input: NewPlanRow): Promise<PlanRow> {
      return c.plan.create({
        data: {
          ...input,
          id: input.id ?? newId(),
          organizationId,
          document: input.document as Prisma.InputJsonValue,
        },
      });
    },
    /** Newest first. */
    listByEnvironment(
      environmentId: string,
      page: { after: { k: string; id: string } | null; take: number },
    ): Promise<PlanRow[]> {
      const { after } = page;
      return c.plan.findMany({
        where: {
          organizationId,
          environmentId,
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
    getExecutionPlan(id: string): Promise<ExecutionPlanRow | null> {
      return c.executionPlan.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    /** Plans by id (used for the cost shown on environments). */
    getMany(ids: string[]): Promise<PlanRow[]> {
      return c.plan.findMany({ where: { organizationId, id: { in: ids } } });
    },
    /** Locks the row until the transaction ends and returns it. */
    async lock(id: string): Promise<PlanRow | null> {
      const locked = await c.$queryRaw<{ id: string }[]>`
        SELECT id::text AS id FROM plans
        WHERE organization_id = ${organizationId}::uuid AND id = ${id}::uuid
        FOR UPDATE`;
      if (locked.length === 0) return null;
      return c.plan.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    /** Sets the new status only while the plan still has status `from`. Returns the affected row count. */
    async updateStatus(
      id: string,
      from: PlanRow['status'],
      to: PlanRow['status'],
      data: PlanUpdate,
    ): Promise<number> {
      const result = await c.plan.updateMany({
        where: { organizationId, id, status: from },
        data: { ...data, status: to },
      });
      return result.count;
    },
    /** Digest of an execution plan of this organization, or null when it does not exist. */
    async executionPlanDigest(executionPlanId: string): Promise<string | null> {
      const row = await c.executionPlan.findUnique({
        where: { organizationId_id: { organizationId, id: executionPlanId } },
        select: { executionPlanDigest: true },
      });
      return row?.executionPlanDigest ?? null;
    },
  };
}

export type PlansRepository = ReturnType<typeof plansRepository>;
