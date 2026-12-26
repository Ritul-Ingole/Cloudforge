import type { RepositoryService } from '@cloudforge/application';
import {
  ConnectRepositoryRequestSchema,
  ListRefsQuerySchema,
  ListRepositoriesQuerySchema,
  RefDtoSchema,
  RepositoryDtoSchema,
  UpdateRepositoryRequestSchema,
  pageSchema,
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
      auth: 'session',
      operationId: 'connectRepository',
      summary: 'Connect repository',
      responses: { 201: RepositoryDtoSchema },
      errors: [404, 409],
      permission: 'repositories.connect',
      idempotent: true,
      body: ConnectRepositoryRequestSchema,
      handler: connectRepository(repos, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/repositories',
      operationId: 'listRepositories',
      summary: 'List repositories',
      responses: { 200: pageSchema(RepositoryDtoSchema) },
      permission: 'repositories.read',
      query: ListRepositoriesQuerySchema,
      handler: listRepositories(repos, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/repositories/:repoId',
      operationId: 'getRepository',
      summary: 'Get repository',
      responses: { 200: RepositoryDtoSchema },
      permission: 'repositories.read',
      handler: getRepository(repos, authz),
    }),
    route({
      method: 'patch',
      path: '/v1/orgs/:orgId/repositories/:repoId',
      auth: 'session',
      operationId: 'updateRepository',
      summary: 'Update repository',
      responses: { 200: RepositoryDtoSchema },
      permission: 'repositories.trust',
      body: UpdateRepositoryRequestSchema,
      handler: updateRepository(repos, authz),
    }),
    route({
      method: 'delete',
      path: '/v1/orgs/:orgId/repositories/:repoId',
      auth: 'session',
      operationId: 'disconnectRepository',
      summary: 'Disconnect repository',
      responses: { 204: null },
      errors: [409],
      permission: 'repositories.connect',
      handler: disconnectRepository(repos, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/repositories/:repoId/refs',
      operationId: 'listRefs',
      summary: 'List refs',
      responses: { 200: pageSchema(RefDtoSchema) },
      errors: [502],
      permission: 'repositories.read',
      query: ListRefsQuerySchema,
      handler: listRefs(repos, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
