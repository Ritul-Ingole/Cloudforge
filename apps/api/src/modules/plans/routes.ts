import type { ApprovalService, PlanService } from '@cloudforge/application';
import {
  ApplyPlanResponseSchema,
  CreatePlanRequestSchema,
  ListPlansQuerySchema,
  PlanDtoSchema,
  PlanSummaryDtoSchema,
  PreparePlanResponseSchema,
  pageSchema,
} from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { ApplyPlanRequestSchema, applyPlan } from './apply.js';
import { cancelPlan, createPlan, getPlan, listPlans, preparePlan } from './handlers.js';

/** @see docs/specs/API.md#9-plans-and-approvals */
export function planRoutes(
  plans: PlanService,
  approvals: ApprovalService,
  authz: Authorizer,
): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/environments/:envId/plans',
      operationId: 'createPlan',
      summary: 'Create plan',
      responses: { 201: PlanDtoSchema },
      errors: [409, 422, 502],
      permission: 'plans.create',
      idempotent: true,
      body: CreatePlanRequestSchema,
      handler: createPlan(plans, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/environments/:envId/plans',
      operationId: 'listPlans',
      summary: 'List plans',
      responses: { 200: pageSchema(PlanSummaryDtoSchema) },
      permission: 'environments.read',
      query: ListPlansQuerySchema,
      handler: listPlans(plans, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/plans/:planId',
      operationId: 'getPlan',
      summary: 'Get plan',
      responses: { 200: PlanDtoSchema },
      permission: 'environments.read',
      handler: getPlan(plans, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/plans/:planId/prepare',
      operationId: 'preparePlan',
      summary: 'Prepare plan',
      responses: { 202: PreparePlanResponseSchema },
      errors: [409],
      permission: 'plans.create',
      idempotent: true,
      handler: preparePlan(plans, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/plans/:planId/apply',
      operationId: 'applyPlan',
      summary: 'Apply plan',
      responses: { 202: ApplyPlanResponseSchema },
      errors: [409],
      permission: 'plans.create',
      idempotent: true,
      body: ApplyPlanRequestSchema,
      handler: applyPlan(approvals, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/plans/:planId/cancel',
      operationId: 'cancelPlan',
      summary: 'Cancel plan',
      responses: { 200: PlanDtoSchema },
      errors: [409],
      permission: 'plans.cancel',
      handler: cancelPlan(plans, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
