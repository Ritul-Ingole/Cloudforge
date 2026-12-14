import type { OrganizationService } from '@cloudforge/application';
import { actorOf } from '@cloudforge/application';
import type { CreateOrganizationRequest, UpdateOrganizationRequest } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { toOrganizationDto } from './mappers.js';

function requireActor(req: TypedRequest<unknown, unknown>) {
  const actor = actorOf(req.ctx.principal);
  if (actor === null) throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
  return actor;
}

/** `GET /v1/orgs`: the organizations the signed-in user belongs to. */
export function listMyOrganizations(orgs: OrganizationService) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const { principal } = req.ctx;
    if (principal.kind !== 'user') throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
    const rows = await orgs.listForUser(principal.userId);
    respond(
      res,
      200,
      rows.map((row) => toOrganizationDto(row, row.role)),
    );
  };
}

/** `POST /v1/orgs`: creates an organization; the caller becomes its owner. */
export function createOrganization(orgs: OrganizationService) {
  return async (req: TypedRequest<CreateOrganizationRequest, unknown>, res: Response): Promise<void> => {
    const org = await orgs.create(requireActor(req), req.body, { requestId: req.ctx.requestId });
    respond(res, 201, toOrganizationDto(org, 'owner'));
  };
}

function orgRole(req: TypedRequest<unknown, unknown>) {
  const org = req.ctx.org;
  // API keys have no role and are resolved only from CF-021; until then every org route has a user.
  if (org?.role == null) throw new AppError('NOT_FOUND', 'Organization not found.');
  return { id: org.id, role: org.role };
}

/** `GET /v1/orgs/{orgId}`. */
export function getOrganization(orgs: OrganizationService) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const { id, role } = orgRole(req);
    const principal = req.ctx.principal;
    if (principal.kind !== 'user') throw new AppError('UNAUTHENTICATED', 'Authentication is required.');
    const mine = (await orgs.listForUser(principal.userId)).find((o) => o.id === id);
    if (mine === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
    respond(res, 200, toOrganizationDto(mine, role));
  };
}

/** `PATCH /v1/orgs/{orgId}`: renames the organization. */
export function updateOrganization(orgs: OrganizationService) {
  return async (req: TypedRequest<UpdateOrganizationRequest, unknown>, res: Response): Promise<void> => {
    const { id, role } = orgRole(req);
    const org = await orgs.update(id, requireActor(req), req.body, { requestId: req.ctx.requestId });
    respond(res, 200, toOrganizationDto(org, role));
  };
}
