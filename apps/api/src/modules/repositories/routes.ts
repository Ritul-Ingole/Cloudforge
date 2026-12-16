import type { RepositoryService } from '@cloudforge/application';
import {
  ConnectRepositoryRequestSchema,
  ListRefsQuerySchema,
  ListRepositoriesQuerySchema,
  UpdateRepositoryRequestSchema,
} from '@cloudforge/contracts';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import {
  connectRepository,
  disconnectRepository,
  getRepository,
  listRefs,
  listRepositories,
  updateRepository,
} from './handlers.js';

/** @see docs/specs/API.md#7-repositories-projects-analyses-and-specs */
export function repositoryRoutes(repos: RepositoryService, authz: Authorizer): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/repositories',
      permission: 'repositories.connect',
      idempotent: true,
      body: ConnectRepositoryRequestSchema,
      handler: connectRepository(repos, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/repositories',
      permission: 'repositories.read',
      query: ListRepositoriesQuerySchema,
      handler: listRepositories(repos, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/repositories/:repoId',
      permission: 'repositories.read',
      handler: getRepository(repos, authz),
    }),
    route({
      method: 'patch',
      path: '/v1/orgs/:orgId/repositories/:repoId',
      permission: 'repositories.trust',
      body: UpdateRepositoryRequestSchema,
      handler: updateRepository(repos, authz),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/repositories/:repoId',
      permission: 'repositories.connect',
      handler: disconnectRepository(repos, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/repositories/:repoId/refs',
      permission: 'repositories.read',
      query: ListRefsQuerySchema,
      handler: listRefs(repos, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
