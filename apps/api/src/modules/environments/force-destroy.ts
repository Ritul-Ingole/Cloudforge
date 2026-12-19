import type { EnvironmentIntentService, EnvironmentService } from '@cloudforge/application';
import { AppError } from '@cloudforge/core';
import { z } from 'zod';
import type { Response } from 'express';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toOperationDto } from '../plans/mappers.js';
import { toEnvironmentDto } from './mappers.js';

/** Body of `forceDestroyEnvironment`: the name must equal the environment name. */
export const ForceDestroyRequestSchema = z.strictObject({ confirmName: z.string().min(1).max(32) });
export type ForceDestroyRequest = z.infer<typeof ForceDestroyRequestSchema>;

/**
 * `POST /v1/orgs/{orgId}/environments/{envId}/force-destroy`: admin destroy of an environment in
 * `needs_intervention`. Session users only. The destroy still checks ownership.
 *
 * @see docs/specs/API.md#8-environments
 */
export function forceDestroyEnvironment(
  environments: EnvironmentService,
  intents: EnvironmentIntentService,
  authz: Authorizer,
) {
  return async (req: TypedRequest<ForceDestroyRequest, unknown>, res: Response): Promise<void> => {
    const org = req.ctx.org;
    if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
    const envId = pathUuid(req.params['envId'], 'envId');
    const subject = await authz.subject(req);
    const operation = await authz.guard(req, 'environments.force_destroy', () =>
      intents.forceDestroy(org.id, subject, envId, req.body.confirmName, { requestId: req.ctx.requestId }),
    );
    const view = await environments.get(org.id, subject, envId);
    respond(res, 202, { environment: toEnvironmentDto(view), operation: toOperationDto(operation) });
  };
}
