import type { PlanService } from '@cloudforge/application';
import type { CreatePlanRequest, ListPlansQuery } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { PlanRow } from '@cloudforge/db';
import type { Response } from 'express';
import { paginate } from '../../http/paginate.js';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toOperationDto, toPlanDto, toPlanSummaryDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

const planId = (req: TypedRequest<unknown, unknown>): string => pathUuid(req.params['planId'], 'planId');

/** `POST /v1/orgs/{orgId}/environments/{envId}/plans`. A rejected plan is stored and answered with 422. */
export function createPlan(plans: PlanService, authz: Authorizer) {
  return async (req: TypedRequest<CreatePlanRequest, unknown>, res: Response): Promise<void> => {
    const environmentId = pathUuid(req.params['envId'], 'envId');
    const view = await authz.guard(req, 'plans.create', async () =>
      plans.create(orgId(req), await authz.subject(req), environmentId, req.body, {
        requestId: req.ctx.requestId,
      }),
    );
    respond(res, 201, toPlanDto(view));
  };
}

/** `GET /v1/orgs/{orgId}/environments/{envId}/plans`, newest first. */
export function listPlans(plans: PlanService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListPlansQuery>, res: Response): Promise<void> => {
    const environmentId = pathUuid(req.params['envId'], 'envId');
    const { limit, cursor } = req.query;
    const subject = await authz.subject(req);
    const page = await paginate<PlanRow>({
      limit,
      cursor,
      sort: { field: 'createdAt', dir: 'desc' },
      keyKind: 'iso-date',
      fetch: (after, take) =>
        plans.list(
          orgId(req),
          subject,
          environmentId,
          after === null ? null : { k: String(after.k), id: after.id },
          take,
        ),
      keyOf: (row) => row.createdAt.toISOString(),
      idOf: (row) => row.id,
    });
    respond(res, 200, { items: page.items.map(toPlanSummaryDto), nextCursor: page.nextCursor });
  };
}

/** `GET /v1/orgs/{orgId}/plans/{planId}`. */
export function getPlan(plans: PlanService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    respond(res, 200, toPlanDto(await plans.get(orgId(req), await authz.subject(req), planId(req))));
  };
}

/** `POST /v1/orgs/{orgId}/plans/{planId}/prepare`. */
export function preparePlan(plans: PlanService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const id = planId(req);
    const result = await authz.guard(req, 'plans.create', async () =>
      plans.prepare(orgId(req), await authz.subject(req), id, { requestId: req.ctx.requestId }),
    );
    respond(res, 202, { plan: toPlanDto(result.plan), operation: toOperationDto(result.operation) });
  };
}

/** `POST /v1/orgs/{orgId}/plans/{planId}/cancel`. */
export function cancelPlan(plans: PlanService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const id = planId(req);
    const view = await authz.guard(req, 'plans.cancel', async () =>
      plans.cancel(orgId(req), await authz.subject(req), id),
    );
    respond(res, 200, toPlanDto(view));
  };
}
