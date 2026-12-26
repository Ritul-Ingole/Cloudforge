import type { GithubInstallationService } from '@cloudforge/application';
import {
  GithubAppInfoDtoSchema,
  GithubInstallLinkDtoSchema,
  GithubInstallationDtoSchema,
  GithubRepositoryCandidateDtoSchema,
  ListCandidatesQuerySchema,
  pageSchema,
} from '@cloudforge/contracts';
import type { ApiDeps } from '../../deps.js';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import {
  completeGithubInstall,
  createInstallLink,
  getGithubApp,
  listGithubInstallations,
  listInstallationRepositories,
} from './handlers.js';
import { z } from 'zod';

/** @see docs/specs/API.md#7-repositories-projects-analyses-and-specs */
export function githubRoutes(
  deps: ApiDeps,
  installs: GithubInstallationService,
  authz: Authorizer,
): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/github/app',
      auth: 'session',
      operationId: 'getGithubAppInfo',
      summary: 'Get github app info',
      responses: { 200: GithubAppInfoDtoSchema },
      permission: 'authenticated',
      handler: getGithubApp(deps),
    }),
    route({
      method: 'post',
      path: '/v1/orgs/:orgId/github/install-links',
      auth: 'session',
      operationId: 'createGithubInstallLink',
      summary: 'Create github install link',
      responses: { 200: GithubInstallLinkDtoSchema },
      errors: [503],
      permission: 'github.manage',
      handler: createInstallLink(installs, authz),
    }),
    // Public at the route level on purpose: with no valid session or state the handler redirects to
    // sign-in instead of answering with a JSON error. The service re-checks session, state and role.
    route({
      method: 'get',
      path: '/v1/github/setup',
      operationId: 'completeGithubInstall',
      summary: 'Complete github install',
      responses: { 302: null },
      errors: [302],
      permission: 'public',
      handler: completeGithubInstall(deps, installs),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/github/installations',
      operationId: 'listGithubInstallations',
      summary: 'List github installations',
      responses: { 200: z.array(GithubInstallationDtoSchema) },
      permission: 'repositories.read',
      handler: listGithubInstallations(installs, authz),
    }),
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/github/installations/:installationRecordId/repositories',
      auth: 'session',
      operationId: 'listInstallationRepositories',
      summary: 'List installation repositories',
      responses: { 200: pageSchema(GithubRepositoryCandidateDtoSchema) },
      errors: [502],
      permission: 'repositories.connect',
      query: ListCandidatesQuerySchema,
      handler: listInstallationRepositories(installs, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
