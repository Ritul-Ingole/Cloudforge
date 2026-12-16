import type { RepositoryService } from '@cloudforge/application';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toFixtureDto } from './mappers.js';

/** `GET /v1/orgs/{orgId}/fixtures`: exactly `{ name, description }` per fixture. */
export function listFixtures(repos: RepositoryService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    if (req.ctx.org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
    const fixtures = await repos.listFixtures(await authz.subject(req));
    respond(res, 200, fixtures.map(toFixtureDto));
  };
}
