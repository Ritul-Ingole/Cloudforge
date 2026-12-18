import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, PlanRow } from '../../types.js';

/** Columns a plan transition may change besides `status`. */
export type PlanUpdate = Pick<
  Prisma.PlanUncheckedUpdateManyInput,
  'statusReason' | 'executionPlanId' | 'supersededByPlanId'
>;

/** Plans of one organization. Created by CF-041 with the methods the transition service needs. */
export function plansRepository(c: Client, organizationId: string) {
  return {
    get(id: string): Promise<PlanRow | null> {
      return c.plan.findUnique({ where: { organizationId_id: { organizationId, id } } });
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
