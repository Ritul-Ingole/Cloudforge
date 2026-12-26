import type { RepositoryService } from '@cloudforge/application';
import { route } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { Authorizer } from '../../middleware/authorize.js';
import { listFixtures } from './handlers.js';
import { FixtureDtoSchema } from '@cloudforge/contracts';
import { z } from 'zod';

/** @see docs/specs/API.md#7-repositories-projects-analyses-and-specs */
export function fixtureRoutes(repos: RepositoryService, authz: Authorizer): RouteDef<unknown, unknown>[] {
  return [
    route({
      method: 'get',
      path: '/v1/orgs/:orgId/fixtures',
      auth: 'session',
      operationId: 'listFixtureRepositories',
      summary: 'List fixture repositories',
      responses: { 200: z.array(FixtureDtoSchema) },
      errors: [404],
      permission: 'repositories.connect',
      handler: listFixtures(repos, authz),
    }),
  ] as RouteDef<unknown, unknown>[];
}
