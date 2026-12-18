import type { SpecService } from '@cloudforge/application';
import type {
  CreateSpecRequest,
  CreateSpecRevisionRequest,
  ListSpecRevisionsQuery,
  ListSpecsQuery,
  ValidateSpecRequest,
} from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { SpecRow } from '@cloudforge/db';
import type { Response } from 'express';
import { paginate } from '../../http/paginate.js';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toSpecDto, toSpecRevisionDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

const specId = (req: TypedRequest<unknown, unknown>): string => pathUuid(req.params['specId'], 'specId');

function revisionParam(req: TypedRequest<unknown, unknown>): number {
  const raw = req.params['revision'];
  if (typeof raw !== 'string' || !/^[1-9]\d{0,8}$/.test(raw)) {
    throw new AppError('VALIDATION_FAILED', 'The request is invalid.', {
      details: [{ path: '/revision', code: 'invalid_revision', message: 'Must be a positive integer.' }],
    });
  }
  return Number(raw);
}

/** `POST /v1/orgs/{orgId}/projects/{projectId}/specs`. */
export function createSpec(specs: SpecService, authz: Authorizer) {
  return async (req: TypedRequest<CreateSpecRequest, unknown>, res: Response): Promise<void> => {
    const projectId = pathUuid(req.params['projectId'], 'projectId');
    const created = await authz.guard(req, 'specs.write', async () =>
      specs.create(orgId(req), await authz.subject(req), projectId, req.body),
    );
    respond(res, 201, { spec: toSpecDto(created.spec), revision: toSpecRevisionDto(created.revision) });
  };
}

/** `GET /v1/orgs/{orgId}/projects/{projectId}/specs`, newest first. */
export function listSpecs(specs: SpecService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListSpecsQuery>, res: Response): Promise<void> => {
    const projectId = pathUuid(req.params['projectId'], 'projectId');
    const { limit, cursor, includeArchived } = req.query;
    const subject = await authz.subject(req);
    const page = await paginate<SpecRow>({
      limit,
      cursor,
      sort: { field: 'createdAt', dir: 'desc' },
      keyKind: 'iso-date',
      fetch: (after, take) =>
        specs.list(
          orgId(req),
          subject,
          projectId,
          includeArchived,
          after === null ? null : { k: String(after.k), id: after.id },
          take,
        ),
      keyOf: (row) => row.createdAt.toISOString(),
      idOf: (row) => row.id,
    });
    respond(res, 200, { items: page.items.map(toSpecDto), nextCursor: page.nextCursor });
  };
}

/** `GET /v1/orgs/{orgId}/specs/{specId}`. */
export function getSpec(specs: SpecService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    respond(res, 200, toSpecDto(await specs.get(orgId(req), await authz.subject(req), specId(req))));
  };
}

/** `GET /v1/orgs/{orgId}/specs/{specId}/revisions`, highest revision first. */
export function listSpecRevisions(specs: SpecService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListSpecRevisionsQuery>, res: Response): Promise<void> => {
    const id = specId(req);
    const { limit, cursor } = req.query;
    const subject = await authz.subject(req);
    const page = await paginate({
      limit,
      cursor,
      sort: { field: 'revision', dir: 'desc' },
      keyKind: 'number',
      fetch: (after, take) =>
        specs.listRevisions(orgId(req), subject, id, after === null ? null : Number(after.k), take),
      keyOf: (view) => view.row.revision,
      idOf: (view) => view.row.id,
    });
    respond(res, 200, { items: page.items.map(toSpecRevisionDto), nextCursor: page.nextCursor });
  };
}

/** `GET /v1/orgs/{orgId}/specs/{specId}/revisions/{revision}`. */
export function getSpecRevision(specs: SpecService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const view = await specs.getRevision(
      orgId(req),
      await authz.subject(req),
      specId(req),
      revisionParam(req),
    );
    respond(res, 200, toSpecRevisionDto(view));
  };
}

/** `POST /v1/orgs/{orgId}/specs/{specId}/revisions`. */
export function createSpecRevision(specs: SpecService, authz: Authorizer) {
  return async (req: TypedRequest<CreateSpecRevisionRequest, unknown>, res: Response): Promise<void> => {
    const id = specId(req);
    const view = await authz.guard(req, 'specs.write', async () =>
      specs.createRevision(orgId(req), await authz.subject(req), id, req.body),
    );
    respond(res, 201, toSpecRevisionDto(view));
  };
}

/** `POST /v1/orgs/{orgId}/specs/{specId}/archive`. */
export function archiveSpec(specs: SpecService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const id = specId(req);
    const row = await authz.guard(req, 'specs.write', async () =>
      specs.archive(orgId(req), await authz.subject(req), id),
    );
    respond(res, 200, toSpecDto(row));
  };
}

/** `POST /v1/orgs/{orgId}/spec-validations`. */
export function validateSpec(specs: SpecService, authz: Authorizer) {
  return async (req: TypedRequest<ValidateSpecRequest, unknown>, res: Response): Promise<void> => {
    respond(res, 200, await specs.validate(orgId(req), await authz.subject(req), req.body));
  };
}
