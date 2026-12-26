import type { ApprovalService } from '@cloudforge/application';
import {
  ApprovalDtoSchema,
  ApprovePlanRequestSchema,
  ApprovePlanResponseSchema,
} from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { approvePlan, revokeApproval } from './handlers.js';

/** @see docs/specs/API.md#9-plans-and-approvals */
export function approvalRoutes(approvals: ApprovalService, authz: Authorizer): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/plans/:planId/approvals',
      operationId: 'approvePlan',
      summary: 'Approve plan',
      responses: { 201: ApprovePlanResponseSchema },
      errors: [403, 409, 422],
      permission: 'plans.approve_local',
      idempotent: true,
      body: ApprovePlanRequestSchema,
      handler: approvePlan(approvals, authz),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/approvals/:approvalId',
      auth: 'session',
      operationId: 'revokeApproval',
      summary: 'Revoke approval',
      responses: { 200: ApprovalDtoSchema },
      errors: [409],
      permission: 'authenticated',
      handler: revokeApproval(approvals, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
