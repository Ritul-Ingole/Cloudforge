import { actorOf } from '@cloudforge/application';
import type { ApprovalService } from '@cloudforge/application';
import type { ApprovePlanRequest } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toOperationDto } from '../plans/mappers.js';
import { toApprovalDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

/** `POST /v1/orgs/{orgId}/plans/{planId}/approvals`. */
export function approvePlan(approvals: ApprovalService, authz: Authorizer) {
  return async (req: TypedRequest<ApprovePlanRequest, unknown>, res: Response): Promise<void> => {
    const planId = pathUuid(req.params['planId'], 'planId');
    const subject = await authz.subject(req);
    const actor = actorOf(subject.principal);
    if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
    const result = await authz.guard(req, 'plans.approve_local', () =>
      approvals.approve(orgId(req), actor, subject, planId, req.body, { requestId: req.ctx.requestId }),
    );
    respond(res, 201, {
      approval: toApprovalDto(result.approval),
      operation: result.operation === null ? null : toOperationDto(result.operation),
    });
  };
}

/** `DELETE /v1/orgs/{orgId}/approvals/{approvalId}`. */
export function revokeApproval(approvals: ApprovalService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const approvalId = pathUuid(req.params['approvalId'], 'approvalId');
    const subject = await authz.subject(req);
    const actor = actorOf(subject.principal);
    if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
    const view = await approvals.revoke(orgId(req), actor, subject, approvalId, {
      requestId: req.ctx.requestId,
    });
    respond(res, 200, toApprovalDto(view));
  };
}
