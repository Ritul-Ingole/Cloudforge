import type { EnvironmentIntentService, EnvironmentService } from '@cloudforge/application';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toOperationDto } from '../plans/mappers.js';
import { toEnvironmentDto } from './mappers.js';

/**
 * `DELETE /v1/orgs/{orgId}/environments/{envId}`: a deletion intent. Replies `202` with the environment and the
 * destroy operation, or `null` when the delete was resolved at once or waits for an operation that cannot be
 * stopped. Repeating the call returns the same state.
 *
 * @see docs/specs/API.md#8-environments
 */
export function deleteEnvironment(
  environments: EnvironmentService,
  intents: EnvironmentIntentService,
  authz: Authorizer,
) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const org = req.ctx.org;
    if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
    const envId = pathUuid(req.params['envId'], 'envId');
    const subject = await authz.subject(req);
    const operation = await authz.guard(req, 'environments.delete', () =>
      intents.deleteEnvironment(org.id, subject, envId, { requestId: req.ctx.requestId }),
    );
    const view = await environments.viewAfterWrite(org.id, envId);
    respond(res, 202, {
      environment: toEnvironmentDto(view),
      operation: operation === null ? null : toOperationDto(operation),
    });
  };
}
