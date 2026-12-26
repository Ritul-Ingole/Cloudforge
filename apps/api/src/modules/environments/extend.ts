import { actorOf } from '@cloudforge/application';
import type { EnvironmentIntentService, EnvironmentService } from '@cloudforge/application';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { z } from 'zod';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toEnvironmentDto } from './mappers.js';

/** Body of `extendEnvironment`. The limit of 72 hours is checked by the service (`TTL_EXTENSION_EXCEEDS_LIMIT`). */
export const ExtendEnvironmentRequestSchema = z.strictObject({ hours: z.number().int().min(1) });
export type ExtendEnvironmentRequest = z.infer<typeof ExtendEnvironmentRequestSchema>;

/**
 * `POST /v1/orgs/{orgId}/environments/{envId}/extend`.
 *
 * @see docs/specs/API.md#8-environments
 * @see docs/specs/POLICY_AND_COST.md#7-quotas-and-extension-limits-application-services
 */
export function extendEnvironment(
  environments: EnvironmentService,
  intents: EnvironmentIntentService,
  authz: Authorizer,
) {
  return async (req: TypedRequest<ExtendEnvironmentRequest, unknown>, res: Response): Promise<void> => {
    const org = req.ctx.org;
    if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
    const envId = pathUuid(req.params['envId'], 'envId');
    const subject = await authz.subject(req);
    const actor = actorOf(subject.principal);
    if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
    await authz.guard(req, 'environments.extend', () => intents.extend(org.id, actor, envId, req.body.hours));
    const view = await environments.viewAfterWrite(org.id, envId);
    respond(res, 200, toEnvironmentDto(view));
  };
}
