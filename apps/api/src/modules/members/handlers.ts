import type { MemberService } from '@cloudforge/application';
import type { UpdateMemberRoleRequest } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { noContent, respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toMemberDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

/** `GET /v1/orgs/{orgId}/members`. */
export function listMembers(members: MemberService) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const rows = await members.list(orgId(req));
    respond(res, 200, rows.map(toMemberDto));
  };
}

/** `PATCH /v1/orgs/{orgId}/members/{userId}`. */
export function updateMemberRole(members: MemberService, authz: Authorizer) {
  return async (req: TypedRequest<UpdateMemberRoleRequest, unknown>, res: Response): Promise<void> => {
    const userId = pathUuid(req.params['userId'], 'userId');
    const row = await authz.guard(req, 'members.manage', async () =>
      members.changeRole(orgId(req), await authz.subject(req), userId, req.body.role, {
        requestId: req.ctx.requestId,
      }),
    );
    respond(res, 200, toMemberDto(row));
  };
}

/** `DELETE /v1/orgs/{orgId}/members/{userId}`: remove a member, or leave the organization. */
export function removeMember(members: MemberService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const userId = pathUuid(req.params['userId'], 'userId');
    await authz.guard(req, 'members.manage', async () =>
      members.remove(orgId(req), await authz.subject(req), userId, { requestId: req.ctx.requestId }),
    );
    noContent(res);
  };
}
