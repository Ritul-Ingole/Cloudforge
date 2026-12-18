import type { EnvironmentService, EnvironmentView } from '@cloudforge/application';
import type {
  CreateEnvironmentRequest,
  ListEnvironmentEventsQuery,
  ListEnvironmentsQuery,
} from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { Response } from 'express';
import { paginate } from '../../http/paginate.js';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toEnvironmentDto, toEventEnvelope, toResourceDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

const envId = (req: TypedRequest<unknown, unknown>): string => pathUuid(req.params['envId'], 'envId');

/** `POST /v1/orgs/{orgId}/environments`. */
export function createEnvironment(environments: EnvironmentService, authz: Authorizer) {
  return async (req: TypedRequest<CreateEnvironmentRequest, unknown>, res: Response): Promise<void> => {
    const view = await authz.guard(req, 'environments.create', async () =>
      environments.create(orgId(req), await authz.subject(req), req.body, { requestId: req.ctx.requestId }),
    );
    respond(res, 201, toEnvironmentDto(view));
  };
}

/** `GET /v1/orgs/{orgId}/environments`: sort `-createdAt` (default), `name` or `expiresAt`. */
export function listEnvironments(environments: EnvironmentService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListEnvironmentsQuery>, res: Response): Promise<void> => {
    const { limit, cursor, projectId, status, targetId, q, includeDeleted, sort } = req.query;
    const subject = await authz.subject(req);
    const byName = sort === 'name';
    const byExpiry = sort === 'expiresAt';
    const page = await paginate<EnvironmentView>({
      limit,
      cursor,
      sort: {
        field: byName ? 'name' : byExpiry ? 'expiresAt' : 'createdAt',
        dir: sort === '-createdAt' ? 'desc' : 'asc',
      },
      keyKind: byName ? 'string' : 'iso-date',
      fetch: (after, take) =>
        environments.listPage(
          orgId(req),
          subject,
          { projectId, statuses: status, targetId, namePrefix: q, includeDeleted },
          sort,
          after === null ? null : { k: String(after.k), id: after.id },
          take,
        ),
      keyOf: (view) =>
        byName
          ? view.row.name
          : byExpiry
            ? view.row.expiresAt.toISOString()
            : view.row.createdAt.toISOString(),
      idOf: (view) => view.row.id,
    });
    respond(res, 200, { items: page.items.map(toEnvironmentDto), nextCursor: page.nextCursor });
  };
}

/** `GET /v1/orgs/{orgId}/environments/{envId}`. */
export function getEnvironment(environments: EnvironmentService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    respond(
      res,
      200,
      toEnvironmentDto(await environments.get(orgId(req), await authz.subject(req), envId(req))),
    );
  };
}

/** `GET /v1/orgs/{orgId}/environments/{envId}/resources`. */
export function listEnvironmentResources(environments: EnvironmentService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const rows = await environments.listResources(orgId(req), await authz.subject(req), envId(req));
    respond(res, 200, rows.map(toResourceDto));
  };
}

/** `GET /v1/orgs/{orgId}/environments/{envId}/events`. */
export function listEnvironmentEvents(environments: EnvironmentService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListEnvironmentEventsQuery>, res: Response): Promise<void> => {
    const { afterSeq, limit } = req.query;
    const page = await environments.listEvents(
      orgId(req),
      await authz.subject(req),
      envId(req),
      afterSeq,
      limit,
    );
    respond(res, 200, { items: page.items.map(toEventEnvelope), nextAfterSeq: page.nextAfterSeq });
  };
}
