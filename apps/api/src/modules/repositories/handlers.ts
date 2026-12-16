import type { RepositoryService } from '@cloudforge/application';
import type {
  ConnectRepositoryRequest,
  ListRefsQuery,
  ListRepositoriesQuery,
  UpdateRepositoryRequest,
} from '@cloudforge/contracts';
import { AppError } from '@cloudforge/core';
import type { RepositoryRow } from '@cloudforge/db';
import type { Response } from 'express';
import { paginate } from '../../http/paginate.js';
import { noContent, respond } from '../../http/respond.js';
import type { TypedRequest } from '../../http/route.js';
import { pathUuid } from '../../http/validate.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { toRefDto, toRepositoryDto } from './mappers.js';

function orgId(req: TypedRequest<unknown, unknown>): string {
  const org = req.ctx.org;
  if (org === undefined) throw new AppError('NOT_FOUND', 'Organization not found.');
  return org.id;
}

const repoId = (req: TypedRequest<unknown, unknown>): string => pathUuid(req.params['repoId'], 'repoId');

/** `POST /v1/orgs/{orgId}/repositories`. The body carries identifiers only. */
export function connectRepository(repos: RepositoryService, authz: Authorizer) {
  return async (req: TypedRequest<ConnectRepositoryRequest, unknown>, res: Response): Promise<void> => {
    const row = await authz.guard(req, 'repositories.connect', async () => {
      const subject = await authz.subject(req);
      const opts = { requestId: req.ctx.requestId };
      return req.body.provider === 'local_fixture'
        ? repos.connectFixture(orgId(req), subject, req.body.fixtureName, opts)
        : repos.connectGithub(
            orgId(req),
            subject,
            { installationRecordId: req.body.installationRecordId, providerRepoId: req.body.providerRepoId },
            opts,
          );
    });
    respond(res, 201, toRepositoryDto(row));
  };
}

/** `GET /v1/orgs/{orgId}/repositories`: newest first. */
export function listRepositories(repos: RepositoryService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListRepositoriesQuery>, res: Response): Promise<void> => {
    const { limit, cursor, includeDisconnected } = req.query;
    const subject = await authz.subject(req);
    const page = await paginate<RepositoryRow>({
      limit,
      cursor,
      sort: { field: 'createdAt', dir: 'desc' },
      keyKind: 'iso-date',
      fetch: (after, take) =>
        repos.listPage(
          orgId(req),
          subject,
          { includeDisconnected },
          after === null ? null : { createdAt: new Date(after.k), id: after.id },
          take,
        ),
      keyOf: (row) => row.createdAt.toISOString(),
      idOf: (row) => row.id,
    });
    respond(res, 200, { items: page.items.map(toRepositoryDto), nextCursor: page.nextCursor });
  };
}

/** `GET /v1/orgs/{orgId}/repositories/{repoId}`. */
export function getRepository(repos: RepositoryService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    respond(res, 200, toRepositoryDto(await repos.get(orgId(req), await authz.subject(req), repoId(req))));
  };
}

/** `PATCH /v1/orgs/{orgId}/repositories/{repoId}`: the owner toggles `trustedForBuild`. */
export function updateRepository(repos: RepositoryService, authz: Authorizer) {
  return async (req: TypedRequest<UpdateRepositoryRequest, unknown>, res: Response): Promise<void> => {
    const id = repoId(req);
    const row = await authz.guard(req, 'repositories.trust', async () =>
      repos.setTrusted(orgId(req), await authz.subject(req), id, req.body.trustedForBuild, {
        requestId: req.ctx.requestId,
      }),
    );
    respond(res, 200, toRepositoryDto(row));
  };
}

/** `DELETE /v1/orgs/{orgId}/repositories/{repoId}`. */
export function disconnectRepository(repos: RepositoryService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, unknown>, res: Response): Promise<void> => {
    const id = repoId(req);
    await authz.guard(req, 'repositories.connect', async () =>
      repos.disconnect(orgId(req), await authz.subject(req), id, { requestId: req.ctx.requestId }),
    );
    noContent(res);
  };
}

/** `GET /v1/orgs/{orgId}/repositories/{repoId}/refs`. */
export function listRefs(repos: RepositoryService, authz: Authorizer) {
  return async (req: TypedRequest<unknown, ListRefsQuery>, res: Response): Promise<void> => {
    const { limit, cursor, type } = req.query;
    const page = await repos.listRefs(orgId(req), await authz.subject(req), repoId(req), type, {
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    });
    respond(res, 200, { items: page.items.map(toRefDto), nextCursor: page.nextCursor });
  };
}
