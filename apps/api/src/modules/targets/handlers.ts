import type { TargetService } from '@cloudforge/application';
import type { CreateTargetRequest, UpdateTargetRequest } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { etagOf, parseIfMatch } from '../policy/mappers.js';
import { toTargetDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

/** `GET /v1/orgs/{orgId}/targets`. */
export function listTargets(targets: TargetService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    respond(res, 200, (await targets.list(orgId(req), await authz.subject(req))).map(toTargetDto));
  };
}

/** `POST /v1/orgs/{orgId}/targets`. */
export function createTarget(targets: TargetService, authz: Authorizer) {
  return async (req: TypedRequest<CreateTargetRequest, unknown>, res: Response): Promise<void> => {
    const created = await authz.guard(req, 'targets.manage', async () =>
      targets.create(orgId(req), await authz.subject(req), req.body, { requestId: req.ctx.requestId }),
    );
    res.setHeader('ETag', etagOf(created.row.configVersion));
    respond(res, 201, toTargetDto(created));
  };
}

/** `GET /v1/orgs/{orgId}/targets/{targetId}`. */
export function getTarget(targets: TargetService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const found = await targets.get(
      orgId(req),
      await authz.subject(req),
      pathUuid(req.params['targetId'], 'targetId'),
    );
    res.setHeader('ETag', etagOf(found.row.configVersion));
    respond(res, 200, toTargetDto(found));
  };
}

/** `PATCH /v1/orgs/{orgId}/targets/{targetId}`. Needs `If-Match`. */
export function updateTarget(targets: TargetService, authz: Authorizer) {
  return async (req: TypedRequest<UpdateTargetRequest, unknown>, res: Response): Promise<void> => {
    const id = pathUuid(req.params['targetId'], 'targetId');
    const ifMatch = parseIfMatch(req.header('if-match'));
    const updated = await authz.guard(req, 'targets.manage', async () =>
      targets.update(orgId(req), await authz.subject(req), id, ifMatch, req.body, {
        requestId: req.ctx.requestId,
      }),
    );
    res.setHeader('ETag', etagOf(updated.row.configVersion));
    respond(res, 200, toTargetDto(updated));
  };
}
