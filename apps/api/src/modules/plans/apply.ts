import { actorOf } from '@cloudforge/application';
import type { ApprovalService } from '@cloudforge/application';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { z } from 'zod';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toOperationDto } from './mappers.js';

/** Body of `applyPlan`. */
export const ApplyPlanRequestSchema = z.strictObject({ approvalId: z.uuid() });
export type ApplyPlanRequest = z.infer<typeof ApplyPlanRequestSchema>;

/**
 * `POST /v1/orgs/{orgId}/plans/{planId}/apply`: queues the apply operation of an approved plan.
 *
 * @see docs/specs/API.md#9-plans-and-approvals
 */
export function applyPlan(approvals: ApprovalService, authz: Authorizer) {
  return async (req: TypedRequest<ApplyPlanRequest, unknown>, res: Response): Promise<void> => {
    const org = req.ctx.org;
    if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
    const planId = pathUuid(req.params['planId'], 'planId');
    const subject = await authz.subject(req);
    const actor = actorOf(subject.principal);
    if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
    const operation = await authz.guard(req, 'plans.create', () =>
      approvals.apply(org.id, actor, subject, planId, req.body.approvalId, { requestId: req.ctx.requestId }),
    );
    respond(res, 202, { operation: toOperationDto(operation) });
  };
}
