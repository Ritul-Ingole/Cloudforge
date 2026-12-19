import { newId } from '@cloudforge/core';
import type { Prisma } from '../../generated/prisma/client.js';
import type { Client, ExecutionPlanRow } from '../../types.js';

export type NewExecutionPlan = {
  id?: string;
  planId: string;
  operationId: string;
  status: ExecutionPlanRow['status'];
  targetKind: ExecutionPlanRow['targetKind'];
  executionPlanDigest: string;
  artifactId: string | null;
  changeSummary: unknown;
  conformance: unknown;
  policyResult: unknown;
  imageDigests: unknown;
  expiresAt: Date;
};

/** Execution plans of one organization. `operation_id` is unique: one prepare operation stores at most one. */
export function executionPlansRepository(c: Client, organizationId: string) {
  return {
    get(id: string): Promise<ExecutionPlanRow | null> {
      return c.executionPlan.findUnique({ where: { organizationId_id: { organizationId, id } } });
    },
    getByOperation(operationId: string): Promise<ExecutionPlanRow | null> {
      return c.executionPlan.findFirst({ where: { organizationId, operationId } });
    },
    /**
     * Inserts the row unless one exists for this operation (a retried `store` phase). Returns the row that
     * exists afterwards and whether this call created it.
     */
    async insertOnce(input: NewExecutionPlan): Promise<{ row: ExecutionPlanRow; created: boolean }> {
      const created = await c.executionPlan.createMany({
        data: [
          {
            ...input,
            id: input.id ?? newId(),
            organizationId,
            changeSummary: input.changeSummary as Prisma.InputJsonValue,
            conformance: input.conformance as Prisma.InputJsonValue,
            policyResult: input.policyResult as Prisma.InputJsonValue,
            imageDigests: input.imageDigests as Prisma.InputJsonValue,
          },
        ],
        skipDuplicates: true,
      });
      const row = await c.executionPlan.findFirst({
        where: { organizationId, operationId: input.operationId },
      });
      if (row === null) throw new Error('execution plan missing after insert');
      return { row, created: created.count === 1 };
    },
  };
}

export type ExecutionPlansRepository = ReturnType<typeof executionPlansRepository>;
