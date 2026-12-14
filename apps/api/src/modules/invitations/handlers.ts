import type { InvitationService } from '@cloudforge/application';
import type { AcceptInvitationRequest, CreateInvitationRequest } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { noContent, respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toOrganizationDto } from '../orgs/mappers.js';
import { toInvitationDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

/** `POST /v1/orgs/{orgId}/invitations`. The token is in this response only. */
export function createInvitation(invitations: InvitationService, authz: Authorizer) {
  return async (req: TypedRequest<CreateInvitationRequest, unknown>, res: Response): Promise<void> => {
    const created = await authz.guard(req, 'invitations.manage', async () =>
      invitations.create(orgId(req), await authz.subject(req), req.body, { requestId: req.ctx.requestId }),
    );
    respond(res, 201, {
      invitation: toInvitationDto(created),
      token: created.token,
      acceptUrl: created.acceptUrl,
    });
  };
}

/** `GET /v1/orgs/{orgId}/invitations`. */
export function listInvitations(invitations: InvitationService) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const rows = await invitations.list(orgId(req));
    respond(res, 200, rows.map(toInvitationDto));
  };
}

/** `DELETE /v1/orgs/{orgId}/invitations/{invitationId}`. */
export function revokeInvitation(invitations: InvitationService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const invitationId = pathUuid(req.params['invitationId'], 'invitationId');
    await authz.guard(req, 'invitations.manage', async () =>
      invitations.revoke(orgId(req), await authz.subject(req), invitationId, {
        requestId: req.ctx.requestId,
      }),
    );
    noContent(res);
  };
}

/** `POST /v1/invitations/accept`. */
export function acceptInvitation(invitations: InvitationService) {
  return async (req: TypedRequest<AcceptInvitationRequest, unknown>, res: Response): Promise<void> => {
    const { principal } = req.ctx;
    if (principal.kind !== 'user') throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
    const org = await invitations.accept(principal.userId, req.body.token, { requestId: req.ctx.requestId });
    respond(res, 200, toOrganizationDto(org, org.role));
  };
}
