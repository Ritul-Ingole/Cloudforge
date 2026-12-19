import type { ApprovalService, PlanService } from '@cloudforge/application';
import { CreatePlanRequestSchema, ListPlansQuerySchema } from '@cloudforge/contracts';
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
      permission: 'plans.create',
      idempotent: true,
      body: CreatePlanRequestSchema,
      handler: createPlan(plans, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/environments/:envId/plans',
      permission: 'environments.read',
      query: ListPlansQuerySchema,
      handler: listPlans(plans, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/plans/:planId',
      permission: 'environments.read',
      handler: getPlan(plans, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/plans/:planId/prepare',
      permission: 'plans.create',
      idempotent: true,
      handler: preparePlan(plans, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/plans/:planId/apply',
      permission: 'plans.create',
      idempotent: true,
      body: ApplyPlanRequestSchema,
      handler: applyPlan(approvals, authz),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/plans/:planId/cancel',
      permission: 'plans.cancel',
      handler: cancelPlan(plans, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
