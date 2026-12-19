import type { ReconcileRequestService } from '@cloudforge/application';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toOperationDto } from '../plans/mappers.js';

/**
 * `POST /v1/orgs/{orgId}/environments/{envId}/reconcile`: queues a reconcile with reason `admin`.
 *
 * @see docs/specs/API.md#8-environments
 */
export function reconcileEnvironment(reconciles: ReconcileRequestService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const org = req.ctx.org;
    if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
    const envId = pathUuid(req.params['envId'], 'envId');
    const subject = await authz.subject(req);
    const operation = await authz.guard(req, 'operations.reconcile', () =>
      reconciles.request(org.id, subject, envId, { requestId: req.ctx.requestId }),
    );
    respond(res, 202, { operation: toOperationDto(operation) });
  };
}
