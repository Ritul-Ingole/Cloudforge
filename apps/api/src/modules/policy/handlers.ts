import type { OrgPolicyService } from '@cloudforge/application';
import type { UpdateOrgPolicyRequest } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { etagOf, parseIfMatch, toOrgPolicyDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

/** `GET /v1/orgs/{orgId}/policy`. */
export function getOrgPolicy(policy: OrgPolicyService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const row = await policy.get(orgId(req), await authz.subject(req));
    res.setHeader('ETag', etagOf(row.version));
    respond(res, 200, toOrgPolicyDto(row));
  };
}

/** `PUT /v1/orgs/{orgId}/policy`. Needs `If-Match`. */
export function updateOrgPolicy(policy: OrgPolicyService, authz: Authorizer) {
  return async (req: TypedRequest<UpdateOrgPolicyRequest, unknown>, res: Response): Promise<void> => {
    const ifMatch = parseIfMatch(req.header('if-match'));
    const row = await authz.guard(req, 'policy.update', async () =>
      policy.update(orgId(req), await authz.subject(req), req.body.settings, ifMatch, {
        requestId: req.ctx.requestId,
      }),
    );
    res.setHeader('ETag', etagOf(row.version));
    respond(res, 200, toOrgPolicyDto(row));
  };
}
