import { decimalText } from '@cloudforge/application';
import type { ApprovalView } from '@cloudforge/application';
import type { ApprovalDto } from '@cloudforge/contracts';

/** The API shape of an approval. */
export function toApprovalDto(view: ApprovalView): ApprovalDto {
  const { row } = view;
  return {
    id: row.id,
    planId: row.planId,
    executionPlanId: row.executionPlanId,
    status: row.status,
    approver: view.approver,
    costCeilingUsdPerHour: decimalText(row.costCeilingUsdPerHour),
    bindingDigest: row.bindingDigest,
    expiresAt: row.expiresAt.toISOString(),
    consumedAt: row.consumedAt === null ? null : row.consumedAt.toISOString(),
    invalidatedReason: row.invalidatedReason,
    createdAt: row.createdAt.toISOString(),
  };
}
