import type { ProjectService } from '@cloudforge/application';
import type { CreateProjectRequest, ListProjectsQuery, UpdateProjectRequest } from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { ProjectWithAnalysis } from '@cloudforge/db';
import type { Response } from 'express';
import { paginate } from '../../http/paginate.js';
import { respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toProjectDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

const projectId = (req: TypedRequest<unknown, unknown>): string =>
  pathUuid(req.params['projectId'], 'projectId');

/** `POST /v1/orgs/{orgId}/projects`. */
export function createProject(projects: ProjectService, authz: Authorizer) {
  return async (req: TypedRequest<CreateProjectRequest, unknown>, res: Response): Promise<void> => {
    const row = await authz.guard(req, 'projects.write', async () =>
      projects.create(orgId(req), await authz.subject(req), req.body),
    );
    respond(res, 201, toProjectDto(row));
  };
}

/** `GET /v1/orgs/{orgId}/projects`: sort `name` (default) or `-createdAt`. */
export function listProjects(projects: ProjectService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListProjectsQuery>, res: Response): Promise<void> => {
    const { limit, cursor, repositoryId, includeArchived, sort } = req.query;
    const subject = await authz.subject(req);
    const byName = sort === 'name';
    const page = await paginate<ProjectWithAnalysis>({
      limit,
      cursor,
      sort: { field: byName ? 'name' : 'createdAt', dir: byName ? 'asc' : 'desc' },
      keyKind: byName ? 'string' : 'iso-date',
      fetch: (after, take) =>
        projects.listPage(
          orgId(req),
          subject,
          { repositoryId, includeArchived },
          sort,
          after === null ? null : { k: String(after.k), id: after.id },
          take,
        ),
      keyOf: (row) => (byName ? row.name : row.createdAt.toISOString()),
      idOf: (row) => row.id,
    });
    respond(res, 200, { items: page.items.map(toProjectDto), nextCursor: page.nextCursor });
  };
}

/** `GET /v1/orgs/{orgId}/projects/{projectId}`. */
export function getProject(projects: ProjectService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    respond(res, 200, toProjectDto(await projects.get(orgId(req), await authz.subject(req), projectId(req))));
  };
}

/** `PATCH /v1/orgs/{orgId}/projects/{projectId}`. */
export function updateProject(projects: ProjectService, authz: Authorizer) {
  return async (req: TypedRequest<UpdateProjectRequest, unknown>, res: Response): Promise<void> => {
    const id = projectId(req);
    const row = await authz.guard(req, 'projects.write', async () =>
      projects.rename(orgId(req), await authz.subject(req), id, req.body.name),
    );
    respond(res, 200, toProjectDto(row));
  };
}

/** `POST /v1/orgs/{orgId}/projects/{projectId}/archive`. */
export function archiveProject(projects: ProjectService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const id = projectId(req);
    const row = await authz.guard(req, 'projects.write', async () =>
      projects.archive(orgId(req), await authz.subject(req), id),
    );
    respond(res, 200, toProjectDto(row));
  };
}
